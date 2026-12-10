//! A small HTTP/1.1 client for the loopback service (Plan §2a): one request per connection to `127.0.0.1`, bounded heads and
//! bodies, Content-Length or chunked framing, and a body stream for the project's event feed. The session travels only in the
//! `X-Orchestra-Session` header and is wiped from memory after use.

use std::fmt::Write as _;
use std::io::{ErrorKind, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4, TcpStream};
use std::time::Duration;

use zeroize::Zeroizing;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const WRITE_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_HEAD_BYTES: usize = 64 * 1024;
/// Twice the app's own ceiling for one project view (ADR-375), so a read the app accepts is never refused here.
pub const MAX_BODY_BYTES: usize = 64 * 1024 * 1024;
const MAX_CHUNK_LINE_BYTES: usize = 4 * 1024;
const MAX_TRAILER_LINES: usize = 64;

/// Why a request did not produce a response.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HttpError {
    /// Nothing accepted the connection: the service is not listening.
    Unreachable,
    /// The connection failed or timed out after the request may have reached the service.
    Lost,
    /// The answer was not bounded, well-formed HTTP.
    Invalid,
}

/// A complete response: its status and decoded body.
#[derive(Debug)]
pub struct Response {
    pub status: u16,
    pub body: Vec<u8>,
}

/// The service's loopback port and the session the shell's rendezvous validation produced.
pub struct Endpoint {
    port: u16,
    session: Zeroizing<String>,
}

impl Endpoint {
    /// Accept only the shell's own bootstrap shape: `http://127.0.0.1:<port>/` and a session that is safe in a header.
    pub fn new(service_base_url: &str, session: Zeroizing<String>) -> Option<Self> {
        let port = service_base_url
            .strip_prefix("http://127.0.0.1:")?
            .strip_suffix('/')?
            .parse::<u16>()
            .ok()
            .filter(|port| *port >= 1024)?;
        let header_safe = (16..=512).contains(&session.len())
            && session
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'));
        header_safe.then_some(Self { port, session })
    }

    /// Send one request and read the whole response.
    pub fn request(
        &self,
        method: &str,
        target: &str,
        body: Option<&[u8]>,
        read_timeout: Duration,
    ) -> Result<Response, HttpError> {
        let mut stream = self.send(method, target, body, "application/json", read_timeout)?;
        let (head, rest) = read_head(&mut stream)?;
        let head = parse_head(&head)?;
        let body = match head.framing {
            Framing::Chunked => read_chunked(&mut stream, rest)?,
            Framing::Length(length) => read_length(&mut stream, rest, length)?,
            Framing::UntilClose => read_until_close(&mut stream, rest)?,
        };
        Ok(Response {
            status: head.status,
            body,
        })
    }

    /// Open a GET whose body arrives over time, such as the event feed, and return its status, media type and body.
    pub fn open_stream(&self, target: &str) -> Result<(u16, String, BodyStream), HttpError> {
        let mut stream = self.send("GET", target, None, "text/event-stream", CONNECT_TIMEOUT)?;
        let (head, rest) = read_head(&mut stream)?;
        let head = parse_head(&head)?;
        let decoder = match head.framing {
            Framing::Chunked => Some(ChunkedDecoder::default()),
            Framing::Length(_) | Framing::UntilClose => None,
        };
        Ok((
            head.status,
            head.content_type,
            BodyStream {
                stream,
                decoder,
                pending: rest,
                ended: false,
            },
        ))
    }

    fn send(
        &self,
        method: &str,
        target: &str,
        body: Option<&[u8]>,
        accept: &str,
        read_timeout: Duration,
    ) -> Result<TcpStream, HttpError> {
        if !target.starts_with('/') || target.bytes().any(|byte| byte <= b' ' || byte >= 0x7f) {
            return Err(HttpError::Invalid);
        }
        let address = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, self.port));
        let mut stream = TcpStream::connect_timeout(&address, CONNECT_TIMEOUT)
            .map_err(|_| HttpError::Unreachable)?;
        stream
            .set_read_timeout(Some(read_timeout))
            .and_then(|()| stream.set_write_timeout(Some(WRITE_TIMEOUT)))
            .map_err(|_| HttpError::Lost)?;
        let _ = stream.set_nodelay(true);
        let head = request_head(
            method,
            target,
            self.port,
            &self.session,
            accept,
            body.map(<[u8]>::len),
        );
        stream
            .write_all(head.as_bytes())
            .and_then(|()| body.map_or(Ok(()), |bytes| stream.write_all(bytes)))
            .map_err(|_| HttpError::Lost)?;
        Ok(stream)
    }
}

/// The request head, built in place so the session is copied once, into memory that is wiped when dropped.
fn request_head(
    method: &str,
    target: &str,
    port: u16,
    session: &str,
    accept: &str,
    body_length: Option<usize>,
) -> Zeroizing<String> {
    let mut head = Zeroizing::new(String::with_capacity(512 + target.len() + session.len()));
    let _ = write!(
        head,
        "{method} {target} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAccept: {accept}\r\n"
    );
    head.push_str("X-Orchestra-Session: ");
    head.push_str(session);
    head.push_str("\r\nConnection: close\r\n");
    match body_length {
        Some(length) => {
            let _ = write!(
                head,
                "Content-Type: application/json\r\nContent-Length: {length}\r\n"
            );
        }
        None if method != "GET" => head.push_str("Content-Length: 0\r\n"),
        None => {}
    }
    head.push_str("\r\n");
    head
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Framing {
    Chunked,
    Length(usize),
    UntilClose,
}

#[derive(Debug)]
struct Head {
    status: u16,
    content_type: String,
    framing: Framing,
}

/// Read up to the blank line that ends the head; return the head and any body bytes read with it.
fn read_head(stream: &mut impl Read) -> Result<(Vec<u8>, Vec<u8>), HttpError> {
    let mut buffer = Vec::with_capacity(8 * 1024);
    let mut chunk = [0_u8; 8 * 1024];
    loop {
        let read = stream.read(&mut chunk).map_err(|_| HttpError::Lost)?;
        if read == 0 {
            return Err(HttpError::Lost);
        }
        let scan_from = buffer.len().saturating_sub(3);
        buffer.extend_from_slice(&chunk[..read]);
        if let Some(end) = buffer[scan_from..]
            .windows(4)
            .position(|window| window == b"\r\n\r\n")
        {
            let end = scan_from + end;
            if end > MAX_HEAD_BYTES {
                return Err(HttpError::Invalid);
            }
            let rest = buffer.split_off(end + 4);
            buffer.truncate(end);
            return Ok((buffer, rest));
        }
        if buffer.len() > MAX_HEAD_BYTES {
            return Err(HttpError::Invalid);
        }
    }
}

/// Parse the status line and the framing headers; chunked transfer coding takes precedence over a length.
fn parse_head(head: &[u8]) -> Result<Head, HttpError> {
    let text = std::str::from_utf8(head).map_err(|_| HttpError::Invalid)?;
    let mut lines = text.split("\r\n");
    let mut status_line = lines.next().ok_or(HttpError::Invalid)?.split(' ');
    if !matches!(status_line.next(), Some("HTTP/1.1" | "HTTP/1.0")) {
        return Err(HttpError::Invalid);
    }
    let status = status_line
        .next()
        .filter(|code| code.len() == 3)
        .and_then(|code| code.parse::<u16>().ok())
        .filter(|code| (100..=599).contains(code))
        .ok_or(HttpError::Invalid)?;
    let mut chunked = false;
    let mut length = None;
    let mut content_type = String::new();
    for line in lines {
        let (name, value) = line.split_once(':').ok_or(HttpError::Invalid)?;
        let value = value.trim();
        if name.eq_ignore_ascii_case("transfer-encoding") {
            chunked |= value
                .split(',')
                .any(|coding| coding.trim().eq_ignore_ascii_case("chunked"));
        } else if name.eq_ignore_ascii_case("content-length") {
            let parsed = value.parse::<usize>().map_err(|_| HttpError::Invalid)?;
            if length.is_some_and(|previous| previous != parsed) {
                return Err(HttpError::Invalid);
            }
            length = Some(parsed);
        } else if name.eq_ignore_ascii_case("content-type") {
            content_type = value.to_ascii_lowercase();
        }
    }
    let framing = if chunked {
        Framing::Chunked
    } else if let Some(length) = length {
        if length > MAX_BODY_BYTES {
            return Err(HttpError::Invalid);
        }
        Framing::Length(length)
    } else {
        Framing::UntilClose
    };
    Ok(Head {
        status,
        content_type,
        framing,
    })
}

fn read_length(
    stream: &mut impl Read,
    mut body: Vec<u8>,
    length: usize,
) -> Result<Vec<u8>, HttpError> {
    let mut chunk = [0_u8; 64 * 1024];
    while body.len() < length {
        let read = stream.read(&mut chunk).map_err(|_| HttpError::Lost)?;
        if read == 0 {
            return Err(HttpError::Lost);
        }
        body.extend_from_slice(&chunk[..read]);
    }
    body.truncate(length);
    Ok(body)
}

fn read_until_close(stream: &mut impl Read, mut body: Vec<u8>) -> Result<Vec<u8>, HttpError> {
    let mut chunk = [0_u8; 64 * 1024];
    loop {
        if body.len() > MAX_BODY_BYTES {
            return Err(HttpError::Invalid);
        }
        let read = stream.read(&mut chunk).map_err(|_| HttpError::Lost)?;
        if read == 0 {
            return Ok(body);
        }
        body.extend_from_slice(&chunk[..read]);
    }
}

fn read_chunked(stream: &mut impl Read, first: Vec<u8>) -> Result<Vec<u8>, HttpError> {
    let mut decoder = ChunkedDecoder::default();
    let mut body = Vec::new();
    let mut input = first;
    let mut chunk = [0_u8; 64 * 1024];
    loop {
        if decoder.feed(&input, &mut body)? {
            return Ok(body);
        }
        if body.len() > MAX_BODY_BYTES {
            return Err(HttpError::Invalid);
        }
        let read = stream.read(&mut chunk).map_err(|_| HttpError::Lost)?;
        if read == 0 {
            return Err(HttpError::Lost);
        }
        input.clear();
        input.extend_from_slice(&chunk[..read]);
    }
}

/// Where an incremental chunked decoder is within the body.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
enum ChunkState {
    #[default]
    Size,
    Data(usize),
    DataEnd,
    Trailer(usize),
    Done,
}

/// Decodes chunked transfer coding from bytes as they arrive, so a read that stops mid-chunk loses nothing.
#[derive(Debug, Default)]
pub struct ChunkedDecoder {
    state: ChunkState,
    line: Vec<u8>,
}

impl ChunkedDecoder {
    /// Append the body bytes `input` carries to `output`; true once the last chunk and its trailer have arrived.
    pub fn feed(&mut self, mut input: &[u8], output: &mut Vec<u8>) -> Result<bool, HttpError> {
        while !input.is_empty() && self.state != ChunkState::Done {
            if let ChunkState::Data(remaining) = self.state {
                let take = remaining.min(input.len());
                output.extend_from_slice(&input[..take]);
                input = &input[take..];
                self.state = if take == remaining {
                    ChunkState::DataEnd
                } else {
                    ChunkState::Data(remaining - take)
                };
                continue;
            }
            let newline = input.iter().position(|byte| *byte == b'\n');
            let end = newline.map_or(input.len(), |index| index + 1);
            if self.line.len() + end > MAX_CHUNK_LINE_BYTES {
                return Err(HttpError::Invalid);
            }
            self.line.extend_from_slice(&input[..end]);
            input = &input[end..];
            if newline.is_some() {
                let line = std::mem::take(&mut self.line);
                self.finish_line(line_content(&line))?;
            }
        }
        Ok(self.state == ChunkState::Done)
    }

    fn finish_line(&mut self, line: &[u8]) -> Result<(), HttpError> {
        self.state = match self.state {
            ChunkState::Size => {
                let size = line.split(|byte| *byte == b';').next().unwrap_or_default();
                match parse_chunk_size(size.trim_ascii())? {
                    0 => ChunkState::Trailer(0),
                    size => ChunkState::Data(size),
                }
            }
            ChunkState::DataEnd if line.is_empty() => ChunkState::Size,
            ChunkState::DataEnd => return Err(HttpError::Invalid),
            ChunkState::Trailer(_) if line.is_empty() => ChunkState::Done,
            ChunkState::Trailer(count) if count < MAX_TRAILER_LINES => {
                ChunkState::Trailer(count + 1)
            }
            ChunkState::Trailer(_) => return Err(HttpError::Invalid),
            state @ (ChunkState::Data(_) | ChunkState::Done) => state,
        };
        Ok(())
    }
}

fn line_content(line: &[u8]) -> &[u8] {
    let line = line.strip_suffix(b"\n").unwrap_or(line);
    line.strip_suffix(b"\r").unwrap_or(line)
}

fn parse_chunk_size(digits: &[u8]) -> Result<usize, HttpError> {
    if digits.is_empty() || digits.len() > 16 {
        return Err(HttpError::Invalid);
    }
    let mut size = 0_usize;
    for digit in digits {
        let value = char::from(*digit).to_digit(16).ok_or(HttpError::Invalid)?;
        size = size
            .checked_mul(16)
            .and_then(|size| size.checked_add(value as usize))
            .ok_or(HttpError::Invalid)?;
    }
    if size > MAX_BODY_BYTES {
        return Err(HttpError::Invalid);
    }
    Ok(size)
}

/// A response body read as it arrives, for the event feed.
pub struct BodyStream {
    stream: TcpStream,
    decoder: Option<ChunkedDecoder>,
    pending: Vec<u8>,
    ended: bool,
}

impl BodyStream {
    /// Wait up to `wait` for more of the body. `Some` with no bytes means nothing arrived in time; `None` means the body ended.
    pub fn next_bytes(&mut self, wait: Duration) -> Result<Option<Vec<u8>>, HttpError> {
        if self.ended {
            return Ok(None);
        }
        let raw = if self.pending.is_empty() {
            self.stream
                .set_read_timeout(Some(wait.max(Duration::from_millis(1))))
                .map_err(|_| HttpError::Lost)?;
            let mut chunk = [0_u8; 16 * 1024];
            match self.stream.read(&mut chunk) {
                Ok(0) => {
                    self.ended = true;
                    return Ok(None);
                }
                Ok(read) => chunk[..read].to_vec(),
                Err(error)
                    if matches!(
                        error.kind(),
                        ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted
                    ) =>
                {
                    return Ok(Some(Vec::new()));
                }
                Err(_) => return Err(HttpError::Lost),
            }
        } else {
            std::mem::take(&mut self.pending)
        };
        match &mut self.decoder {
            None => Ok(Some(raw)),
            Some(decoder) => {
                let mut decoded = Vec::new();
                self.ended = decoder.feed(&raw, &mut decoded)?;
                Ok(Some(decoded))
            }
        }
    }

    /// Read what remains of a short body, such as an error envelope, within the overall limit.
    pub fn read_remaining(&mut self, limit: usize) -> Vec<u8> {
        let mut body = Vec::new();
        while body.len() <= limit {
            match self.next_bytes(Duration::from_secs(5)) {
                Ok(Some(bytes)) if !bytes.is_empty() => body.extend_from_slice(&bytes),
                _ => break,
            }
        }
        body
    }
}

/// Percent-encode one path segment or query value.
pub fn encode(component: &str) -> String {
    let mut encoded = String::with_capacity(component.len());
    for byte in component.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            encoded.push(char::from(byte));
        } else {
            let _ = write!(encoded, "%{byte:02X}");
        }
    }
    encoded
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decode_all(pieces: &[&[u8]]) -> Result<(Vec<u8>, bool), HttpError> {
        let mut decoder = ChunkedDecoder::default();
        let mut body = Vec::new();
        let mut done = false;
        for piece in pieces {
            done = decoder.feed(piece, &mut body)?;
        }
        Ok((body, done))
    }

    #[test]
    fn endpoint_accepts_only_the_shells_loopback_bootstrap() {
        let session = || Zeroizing::new("a".repeat(43));
        assert!(Endpoint::new("http://127.0.0.1:43123/", session()).is_some());
        assert!(Endpoint::new("http://127.0.0.1:80/", session()).is_none());
        assert!(Endpoint::new("http://localhost:43123/", session()).is_none());
        assert!(Endpoint::new("http://127.0.0.1:43123", session()).is_none());
        assert!(Endpoint::new("http://127.0.0.1:43123/", Zeroizing::new("short".into())).is_none());
        assert!(Endpoint::new(
            "http://127.0.0.1:43123/",
            Zeroizing::new(format!("{}\r\nX: y", "a".repeat(40)))
        )
        .is_none());
    }

    #[test]
    fn request_head_carries_the_session_header_and_body_framing() {
        let head = request_head(
            "POST",
            "/projects/p/reset",
            43123,
            "s".repeat(32).as_str(),
            "application/json",
            Some(17),
        );
        assert!(head.starts_with("POST /projects/p/reset HTTP/1.1\r\nHost: 127.0.0.1:43123\r\n"));
        assert!(head.contains(&format!("\r\nX-Orchestra-Session: {}\r\n", "s".repeat(32))));
        assert!(head.contains("\r\nContent-Type: application/json\r\nContent-Length: 17\r\n"));
        assert!(head.ends_with("\r\n\r\n"));
        let empty = request_head(
            "POST",
            "/projects/p/activate",
            43123,
            "s".repeat(32).as_str(),
            "application/json",
            None,
        );
        assert!(empty.contains("\r\nContent-Length: 0\r\n") && !empty.contains("Content-Type"));
        let read = request_head(
            "GET",
            "/handshake",
            43123,
            "s".repeat(32).as_str(),
            "application/json",
            None,
        );
        assert!(!read.contains("Content-Length"));
    }

    #[test]
    fn head_framing_prefers_chunked_and_bounds_lengths() {
        let chunked =
            parse_head(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nTransfer-Encoding: chunked")
                .unwrap();
        assert_eq!(chunked.framing, Framing::Chunked);
        let sized = parse_head(
            b"HTTP/1.1 404 Not Found\r\ncontent-length: 12\r\nContent-Type: Application/JSON",
        )
        .unwrap();
        assert_eq!(
            (sized.status, sized.framing, sized.content_type.as_str()),
            (404, Framing::Length(12), "application/json")
        );
        assert_eq!(
            parse_head(b"HTTP/1.1 200 OK").unwrap().framing,
            Framing::UntilClose
        );
        assert!(parse_head(b"HTTP/1.1 200 OK\r\nContent-Length: 1\r\nContent-Length: 2").is_err());
        assert!(parse_head(
            format!("HTTP/1.1 200 OK\r\nContent-Length: {}", MAX_BODY_BYTES + 1).as_bytes()
        )
        .is_err());
        assert!(parse_head(b"SPDY/3 200 OK").is_err());
        assert!(parse_head(b"HTTP/1.1 2000 OK").is_err());
    }

    #[test]
    fn head_reader_returns_body_bytes_read_with_the_head() {
        let mut input: &[u8] = b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello";
        let (head, rest) = read_head(&mut input).unwrap();
        assert_eq!(head, b"HTTP/1.1 200 OK\r\nContent-Length: 5");
        assert_eq!(rest, b"hello");
        let mut short: &[u8] = b"HTTP/1.1 200 OK\r\n";
        assert_eq!(read_head(&mut short).unwrap_err(), HttpError::Lost);
        let oversized = format!(
            "HTTP/1.1 200 OK\r\nX: {}\r\n\r\n",
            "a".repeat(MAX_HEAD_BYTES + 10)
        );
        assert_eq!(
            read_head(&mut oversized.as_bytes()).unwrap_err(),
            HttpError::Invalid
        );
    }

    #[test]
    fn length_and_close_framing_read_exact_bodies() {
        let mut rest: &[u8] = b"lo world";
        assert_eq!(
            read_length(&mut rest, b"hel".to_vec(), 5).unwrap(),
            b"hello"
        );
        let mut cut: &[u8] = b"lo";
        assert_eq!(
            read_length(&mut cut, b"hel".to_vec(), 9).unwrap_err(),
            HttpError::Lost
        );
        let mut tail: &[u8] = b" world";
        assert_eq!(
            read_until_close(&mut tail, b"hello".to_vec()).unwrap(),
            b"hello world"
        );
    }

    #[test]
    fn chunked_bodies_decode_across_any_split() {
        let wire: &[u8] = b"5;ext=1\r\nhello\r\n6\r\n world\r\n0\r\nTrailer: x\r\n\r\n";
        for split in 0..wire.len() {
            let (body, done) = decode_all(&[&wire[..split], &wire[split..]]).unwrap();
            assert_eq!(
                (body.as_slice(), done),
                (&b"hello world"[..], true),
                "split at {split}"
            );
        }
        let bytewise: Vec<&[u8]> = wire.chunks(1).collect();
        assert_eq!(
            decode_all(&bytewise).unwrap(),
            (b"hello world".to_vec(), true)
        );
        assert_eq!(
            decode_all(&[b"5\r\nhel"]).unwrap(),
            (b"hel".to_vec(), false)
        );
    }

    #[test]
    fn chunked_bodies_refuse_malformed_framing() {
        assert!(decode_all(&[b"zz\r\n"]).is_err());
        assert!(decode_all(&[b"3\r\nabcX\r\n"]).is_err());
        assert!(decode_all(&[b"11111111111111111\r\n"]).is_err());
        assert!(decode_all(&[format!("{:x}\r\n", MAX_BODY_BYTES + 1).as_bytes()]).is_err());
        assert!(decode_all(&[&[b'1'; MAX_CHUNK_LINE_BYTES + 1]]).is_err());
        let mut many_trailers = b"0\r\n".to_vec();
        for _ in 0..=MAX_TRAILER_LINES {
            many_trailers.extend_from_slice(b"X: y\r\n");
        }
        assert!(decode_all(&[&many_trailers]).is_err());
    }

    #[test]
    fn components_are_percent_encoded() {
        assert_eq!(encode("proj-1.a_b~"), "proj-1.a_b~");
        assert_eq!(encode("a b/c:d@e?"), "a%20b%2Fc%3Ad%40e%3F");
        assert_eq!(encode("é"), "%C3%A9");
    }
}
