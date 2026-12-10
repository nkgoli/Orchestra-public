//! P10SECFIX-01: authenticated CONNECT transport; DNS results are the exact socket destinations.
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use std::{
    io::{self, Read, Write},
    net::{IpAddr, Ipv4Addr, Shutdown, SocketAddr, TcpListener, TcpStream, ToSocketAddrs},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc, Arc, OnceLock,
    },
    thread,
    time::{Duration, Instant},
};
use zeroize::Zeroizing;

const MAX_CONNECTIONS: usize = 64;
const MAX_HEADER: usize = 8 * 1024;
const DNS_TIMEOUT: Duration = Duration::from_secs(3);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const HEADER_TIMEOUT: Duration = Duration::from_secs(5);
const POLL: Duration = Duration::from_millis(10);
type Resolver = dyn Fn(&str, u16) -> io::Result<Vec<SocketAddr>> + Send + Sync;

/// Across all browser profiles, timed-out OS lookups retain their permit until they finish.
/// The OS resolver cannot be cancelled, so there is no unbounded replacement-worker queue.
struct DnsPool {
    active: Arc<AtomicUsize>,
    limit: usize,
    resolve: Arc<Resolver>,
}
impl DnsPool {
    fn system() -> Arc<Self> {
        static POOL: OnceLock<Arc<DnsPool>> = OnceLock::new();
        POOL.get_or_init(|| {
            Arc::new(Self {
                active: Arc::new(AtomicUsize::new(0)),
                limit: 4,
                resolve: Arc::new(|host, port| {
                    (host, port).to_socket_addrs().map(|a| a.take(33).collect())
                }),
            })
        })
        .clone()
    }
    fn resolve(&self, host: String, port: u16, timeout: Duration) -> io::Result<Vec<SocketAddr>> {
        let permit = Permit::take(&self.active, self.limit)?;
        let resolver = self.resolve.clone();
        let (tx, rx) = mpsc::sync_channel(1);
        thread::Builder::new()
            .name("orchestra-browser-dns".into())
            .spawn(move || {
                let _permit = permit;
                let _ = tx.send(resolver(&host, port));
            })?;
        rx.recv_timeout(timeout)
            .map_err(|_| io::Error::from(io::ErrorKind::TimedOut))?
    }
}
struct Permit(Arc<AtomicUsize>);
impl Permit {
    fn take(active: &Arc<AtomicUsize>, limit: usize) -> io::Result<Self> {
        active
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |n| {
                (n < limit).then_some(n + 1)
            })
            .map_err(|_| io::Error::from(io::ErrorKind::WouldBlock))?;
        Ok(Self(active.clone()))
    }
}
impl Drop for Permit {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

/// The credentials remain native and are supplied only for the exact proxy's 407 challenge.
#[derive(Clone)]
pub(super) struct ProxyCredentials {
    pub origin: String,
    pub password: Arc<Zeroizing<String>>,
    supplied: Arc<AtomicUsize>,
}
struct ProxyState {
    stop: AtomicBool,
    credentials: ProxyCredentials,
    expected_auth: Zeroizing<String>,
    active: Arc<AtomicUsize>,
    dns: Arc<DnsPool>,
    challenges: AtomicUsize,
    authenticated: AtomicUsize,
    connected: AtomicUsize,
}
/// Dropping the session promptly stops acceptance and relay; outstanding DNS is globally bounded.
pub(super) struct BrowserProxy {
    state: Arc<ProxyState>,
}
impl BrowserProxy {
    pub fn start() -> Result<Self, &'static str> {
        let listener =
            TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).map_err(|_| "BROWSER_PROXY_UNAVAILABLE")?;
        listener
            .set_nonblocking(true)
            .map_err(|_| "BROWSER_PROXY_UNAVAILABLE")?;
        let address = listener
            .local_addr()
            .map_err(|_| "BROWSER_PROXY_UNAVAILABLE")?;
        let password = Zeroizing::new(format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        ));
        let expected_auth = Zeroizing::new(format!(
            "Basic {}",
            BASE64.encode(format!("orchestra:{}", password.as_str()))
        ));
        let state = Arc::new(ProxyState {
            stop: AtomicBool::new(false),
            credentials: ProxyCredentials {
                origin: format!("http://{address}"),
                password: Arc::new(password),
                supplied: Arc::new(AtomicUsize::new(0)),
            },
            expected_auth,
            active: Arc::new(AtomicUsize::new(0)),
            dns: DnsPool::system(),
            challenges: AtomicUsize::new(0),
            authenticated: AtomicUsize::new(0),
            connected: AtomicUsize::new(0),
        });
        let worker_state = state.clone();
        thread::Builder::new()
            .name("orchestra-browser-proxy".into())
            .spawn(move || accept(listener, worker_state))
            .map_err(|_| "BROWSER_PROXY_UNAVAILABLE")?;
        Ok(Self { state })
    }
    // Native acceptance reads content-free counters; ordinary tabs do not expose them.
    #[allow(dead_code)]
    pub fn stats(&self) -> [usize; 4] {
        [
            self.state.challenges.load(Ordering::Relaxed),
            self.state.authenticated.load(Ordering::Relaxed),
            self.state.connected.load(Ordering::Relaxed),
            self.state.credentials.supplied.load(Ordering::Relaxed),
        ]
    }
    pub fn stop(&self) {
        self.state.stop.store(true, Ordering::Release);
    }
    pub fn credentials(&self) -> ProxyCredentials {
        self.state.credentials.clone()
    }
    pub fn url(&self) -> &str {
        &self.state.credentials.origin
    }
}
impl Drop for BrowserProxy {
    fn drop(&mut self) {
        self.state.stop.store(true, Ordering::Release);
    }
}

fn accept(listener: TcpListener, state: Arc<ProxyState>) {
    while !state.stop.load(Ordering::Acquire) {
        match listener.accept() {
            Ok((stream, _)) => {
                let Ok(permit) = Permit::take(&state.active, MAX_CONNECTIONS) else {
                    continue;
                };
                let state = state.clone();
                let _ = thread::Builder::new()
                    .name("orchestra-browser-tunnel".into())
                    .spawn(move || {
                        let _permit = permit;
                        let _ = serve(stream, &state);
                    });
            }
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => thread::sleep(POLL),
            Err(_) => break,
        }
    }
}
fn fail() -> io::Error {
    io::Error::from(io::ErrorKind::PermissionDenied)
}
fn stopped(state: &ProxyState) -> io::Result<()> {
    if state.stop.load(Ordering::Acquire) {
        Err(io::Error::from(io::ErrorKind::Interrupted))
    } else {
        Ok(())
    }
}
fn read_header(
    stream: &mut TcpStream,
    stop: &AtomicBool,
    deadline: Instant,
) -> io::Result<Vec<u8>> {
    stream.set_nonblocking(true)?;
    let mut bytes = Vec::new();
    // Read only the CONNECT headers. No tunnel bytes or proxy credentials are forwarded.
    while bytes.len() < MAX_HEADER {
        if stop.load(Ordering::Acquire) || Instant::now() >= deadline {
            return Err(io::Error::from(io::ErrorKind::TimedOut));
        }
        let mut byte = [0];
        match stream.read(&mut byte) {
            Ok(0) => return Err(io::Error::from(io::ErrorKind::UnexpectedEof)),
            Ok(_) => {
                bytes.push(byte[0]);
                if bytes.ends_with(b"\r\n\r\n") {
                    return Ok(bytes);
                }
            }
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => thread::sleep(POLL),
            Err(e) => return Err(e),
        }
    }
    Err(fail())
}
fn parse_connect(header: &[u8], expected_auth: &str) -> io::Result<(String, u16)> {
    let text = std::str::from_utf8(header).map_err(|_| fail())?;
    let mut lines = text.split("\r\n");
    let words: Vec<_> = lines.next().ok_or_else(fail)?.split(' ').collect();
    if words.len() != 3 || words[0] != "CONNECT" || !matches!(words[2], "HTTP/1.1" | "HTTP/1.0") {
        return Err(fail());
    }
    let mut authorized = false;
    let mut auth_seen = false;
    for line in lines.filter(|line| !line.is_empty()) {
        let (name, value) = line.split_once(':').ok_or_else(fail)?;
        if name.eq_ignore_ascii_case("proxy-authorization") {
            if auth_seen {
                return Err(fail());
            }
            auth_seen = true;
            let value = value.trim();
            authorized = constant_time_equal(value.as_bytes(), expected_auth.as_bytes());
        }
        if name.eq_ignore_ascii_case("content-length")
            || name.eq_ignore_ascii_case("transfer-encoding")
        {
            return Err(fail());
        }
    }
    if !authorized {
        return Err(io::Error::from(io::ErrorKind::NotConnected));
    }
    parse_authority(words[1])
}
fn constant_time_equal(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    left.iter()
        .zip(right)
        .fold(0u8, |difference, (a, b)| difference | (a ^ b))
        == 0
}
fn parse_authority(value: &str) -> io::Result<(String, u16)> {
    if value.len() > 300 || value.contains(['/', '?', '#', '@', '\\']) {
        return Err(fail());
    }
    let url = tauri::Url::parse(&format!("https://{value}/")).map_err(|_| fail())?;
    let host = url
        .host_str()
        .ok_or_else(fail)?
        .trim_matches(['[', ']'])
        .to_ascii_lowercase();
    let port = url.port_or_known_default().ok_or_else(fail)?;
    if !value.ends_with(&format!(":{port}"))
        || port == 0
        || super::public_address::host_is_reserved_name(&host)
    {
        return Err(fail());
    }
    if host
        .parse::<IpAddr>()
        .is_ok_and(|ip| !super::public_address::ip_is_public(ip))
    {
        return Err(fail());
    }
    Ok((host, port))
}
fn admitted_addresses(host: &str, port: u16, dns: &DnsPool) -> io::Result<Vec<SocketAddr>> {
    let addresses = match host.parse::<IpAddr>() {
        Ok(ip) => vec![SocketAddr::new(ip, port)],
        Err(_) => dns.resolve(host.to_string(), port, DNS_TIMEOUT)?,
    };
    if addresses.is_empty()
        || addresses.len() > 32
        || addresses
            .iter()
            .any(|a| a.port() != port || !super::public_address::ip_is_public(a.ip()))
    {
        return Err(fail());
    }
    Ok(addresses)
}
fn connect_vetted(
    addresses: &[SocketAddr],
    connect: impl Fn(&SocketAddr, Duration) -> io::Result<TcpStream>,
) -> io::Result<TcpStream> {
    let deadline = Instant::now() + CONNECT_TIMEOUT;
    for address in addresses {
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            break;
        };
        // Never pass a hostname to the connector: this is the DNS-rebinding fence.
        if let Ok(stream) = connect(address, remaining) {
            return Ok(stream);
        }
    }
    Err(io::Error::from(io::ErrorKind::TimedOut))
}
fn serve(mut client: TcpStream, state: &ProxyState) -> io::Result<()> {
    let header = Zeroizing::new(read_header(
        &mut client,
        &state.stop,
        Instant::now() + HEADER_TIMEOUT,
    )?);
    let request = parse_connect(&header, &state.expected_auth);
    drop(header);
    let (host, port) = match request {
        Ok(request) => request,
        Err(error) => {
            let response = if error.kind() == io::ErrorKind::NotConnected {
                state.challenges.fetch_add(1, Ordering::Relaxed);
                b"HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"Orchestra Browser\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".as_slice()
            } else {
                b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    .as_slice()
            };
            let _ = client.write_all(response);
            return Err(error);
        }
    };
    state.authenticated.fetch_add(1, Ordering::Relaxed);
    stopped(state)?;
    let addresses = admitted_addresses(&host, port, &state.dns)?;
    stopped(state)?;
    let upstream = connect_vetted(&addresses, TcpStream::connect_timeout)?;
    stopped(state)?;
    state.connected.fetch_add(1, Ordering::Relaxed);
    client.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")?;
    relay(client, upstream, &state.stop)
}
/// A single worker relays both directions with bounded buffers and backpressure.
/// Nonblocking sockets let session shutdown cancel even an idle TLS/WebSocket tunnel.
fn relay(mut client: TcpStream, mut upstream: TcpStream, stop: &AtomicBool) -> io::Result<()> {
    client.set_nonblocking(true)?;
    upstream.set_nonblocking(true)?;
    let mut outbound = Buffer::default();
    let mut inbound = Buffer::default();
    while !stop.load(Ordering::Acquire) {
        let activity = outbound.step(&mut client, &mut upstream)?
            | inbound.step(&mut upstream, &mut client)?;
        if outbound.finished() && inbound.finished() {
            break;
        }
        if !activity {
            thread::sleep(POLL);
        }
    }
    let _ = client.shutdown(Shutdown::Both);
    let _ = upstream.shutdown(Shutdown::Both);
    Ok(())
}
struct Buffer {
    bytes: [u8; 16384],
    start: usize,
    end: usize,
    eof: bool,
    shutdown: bool,
}
impl Default for Buffer {
    fn default() -> Self {
        Self {
            bytes: [0; 16384],
            start: 0,
            end: 0,
            eof: false,
            shutdown: false,
        }
    }
}
impl Buffer {
    fn finished(&self) -> bool {
        self.eof && self.start == self.end
    }
    fn step(&mut self, source: &mut TcpStream, destination: &mut TcpStream) -> io::Result<bool> {
        let mut activity = false;
        if self.start == self.end && !self.eof {
            self.start = 0;
            self.end = 0;
            match source.read(&mut self.bytes) {
                Ok(0) => self.eof = true,
                Ok(n) => {
                    self.end = n;
                    activity = true;
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {}
                Err(e) => return Err(e),
            }
        }
        if self.start < self.end {
            match destination.write(&self.bytes[self.start..self.end]) {
                Ok(0) => return Err(io::Error::from(io::ErrorKind::WriteZero)),
                Ok(n) => {
                    self.start += n;
                    activity = true;
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {}
                Err(e) => return Err(e),
            }
        }
        if self.finished() && !self.shutdown {
            destination.shutdown(Shutdown::Write)?;
            self.shutdown = true;
        }
        Ok(activity)
    }
}
/// Supply native credentials exclusively to the proxy-origin challenge, never origin-server auth.
#[cfg(windows)]
pub(super) fn install_credentials(
    webview: &tauri::Webview,
    credentials: ProxyCredentials,
) -> Result<(), &'static str> {
    use webview2_com::{
        take_pwstr, BasicAuthenticationRequestedEventHandler,
        Microsoft::Web::WebView2::Win32::{ICoreWebView2, ICoreWebView2_10},
    };
    use windows::core::{Interface, HSTRING, PWSTR};
    let (sender, receiver) = mpsc::sync_channel(1);
    webview
        .with_webview(move |platform| {
            let result = (|| -> windows::core::Result<()> {
                let core: ICoreWebView2 = unsafe { platform.controller().CoreWebView2()? };
                let core10: ICoreWebView2_10 = core.cast()?;
                let handler =
                    BasicAuthenticationRequestedEventHandler::create(Box::new(move |_, args| {
                        let Some(args) = args else {
                            return Ok(());
                        };
                        let mut uri = PWSTR::null();
                        unsafe {
                            args.Uri(&mut uri)?;
                            let uri = take_pwstr(uri);
                            if !matches_proxy_origin(&uri, &credentials.origin) {
                                args.SetCancel(true)?;
                                return Ok(());
                            }
                            args.SetCancel(false)?;
                            let response = args.Response()?;
                            response.SetUserName(&HSTRING::from("orchestra"))?;
                            response.SetPassword(&HSTRING::from(credentials.password.as_str()))?;
                            credentials.supplied.fetch_add(1, Ordering::Relaxed);
                        }
                        Ok(())
                    }));
                let mut token = 0;
                unsafe {
                    core10.add_BasicAuthenticationRequested(&handler, &mut token)?;
                }
                Ok(())
            })();
            let _ = sender.send(result.map_err(|_| ()));
        })
        .map_err(|_| "BROWSER_PROXY_AUTH_UNAVAILABLE")?;
    receiver
        .recv_timeout(Duration::from_secs(2))
        .map_err(|_| "BROWSER_PROXY_AUTH_UNAVAILABLE")?
        .map_err(|_| "BROWSER_PROXY_AUTH_UNAVAILABLE")
}
fn matches_proxy_origin(candidate: &str, origin: &str) -> bool {
    candidate == origin || candidate.strip_suffix('/') == Some(origin)
}

#[cfg(not(windows))]
pub(super) fn install_credentials(
    _webview: &tauri::Webview,
    _credentials: ProxyCredentials,
) -> Result<(), &'static str> {
    Err("BROWSER_PROXY_AUTH_UNAVAILABLE")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    fn pool(
        resolve: impl Fn(&str, u16) -> io::Result<Vec<SocketAddr>> + Send + Sync + 'static,
    ) -> DnsPool {
        DnsPool {
            active: Arc::new(AtomicUsize::new(0)),
            limit: 1,
            resolve: Arc::new(resolve),
        }
    }
    #[test]
    fn native_credentials_never_match_an_origin_server_or_malformed_proxy_uri() {
        let proxy = "http://127.0.0.1:43123";
        assert!(matches_proxy_origin(proxy, proxy));
        assert!(matches_proxy_origin("http://127.0.0.1:43123/", proxy));
        for value in [
            "https://127.0.0.1:43123/",
            "http://127.0.0.1:43124/",
            "http://example.com:43123/",
            "http://127.0.0.1:43123/path",
            "http://127.0.0.1:43123/?q=1",
            "http://127.0.0.1:43123/#fragment",
            "http://user@127.0.0.1:43123/",
        ] {
            assert!(!matches_proxy_origin(value, proxy));
        }
    }
    #[test]
    fn live_listener_authenticates_denies_private_connect_and_shuts_down() {
        let proxy = BrowserProxy::start().unwrap();
        let address = proxy.url().strip_prefix("http://").unwrap().to_owned();
        let send = |request: &str| {
            let mut client = TcpStream::connect(&address).unwrap();
            client
                .set_read_timeout(Some(Duration::from_secs(1)))
                .unwrap();
            client.write_all(request.as_bytes()).unwrap();
            let mut response = String::new();
            client.read_to_string(&mut response).unwrap();
            response
        };
        assert!(send("CONNECT example.com:443 HTTP/1.1\r\n\r\n").starts_with("HTTP/1.1 407"));
        let auth = format!(
            "Basic {}",
            BASE64.encode(format!(
                "orchestra:{}",
                proxy.credentials().password.as_str()
            ))
        );
        assert!(send(&format!(
            "CONNECT 127.0.0.1:443 HTTP/1.1\r\nProxy-Authorization: {auth}\r\n\r\n"
        ))
        .starts_with("HTTP/1.1 403"));
        assert!(send(&format!("CONNECT example.com:443 HTTP/1.1\r\nProxy-Authorization: {auth}\r\nContent-Length: 1\r\n\r\n")).starts_with("HTTP/1.1 403"));
        assert_eq!(proxy.stats()[1], 0);
        proxy.stop();
        let deadline = Instant::now() + Duration::from_secs(1);
        loop {
            if TcpStream::connect(&address).is_err() {
                break;
            }
            assert!(Instant::now() < deadline);
            thread::sleep(POLL);
        }
    }
    #[test]
    fn header_size_limit_is_enforced_before_admitting_tunnel_bytes() {
        let (mut server, mut client) = pair();
        let bytes = vec![b'x'; MAX_HEADER + 1];
        client.write_all(&bytes).unwrap();
        assert!(read_header(
            &mut server,
            &AtomicBool::new(false),
            Instant::now() + Duration::from_secs(1)
        )
        .is_err());
    }
    #[test]
    fn authenticate_before_admitting_an_exact_connect_authority() {
        let secret = "Basic fixed-test-only";
        let request = |authority: &str| {
            format!("CONNECT {authority} HTTP/1.1\r\nProxy-Authorization: {secret}\r\n\r\n")
        };
        assert_eq!(
            parse_connect(request("example.test:443").as_bytes(), secret).unwrap(),
            ("example.test".into(), 443)
        );
        for authority in [
            "127.0.0.1:443",
            "10.0.0.1:443",
            "[::1]:443",
            "localhost.:443",
            "example.test:0",
            "example.test:443/path",
            "user@example.test:443",
            "example.test",
        ] {
            assert!(
                parse_connect(request(authority).as_bytes(), secret).is_err(),
                "{authority}"
            );
        }
        assert!(parse_connect(b"GET https://example.test/ HTTP/1.1\r\n\r\n", secret).is_err());
        assert_eq!(
            parse_connect(b"CONNECT example.test:443 HTTP/1.1\r\n\r\n", secret)
                .unwrap_err()
                .kind(),
            io::ErrorKind::NotConnected
        );
        assert!(parse_connect(b"CONNECT example.test:443 HTTP/1.1\r\nProxy-Authorization: Basic fixed-test-only\r\nProxy-Authorization: other\r\n\r\n", secret).is_err());
    }
    #[test]
    fn rebinding_cannot_replace_the_address_passed_to_connect() {
        let calls = Arc::new(AtomicUsize::new(0));
        let resolve_calls = calls.clone();
        let dns = pool(move |_, port| {
            let ip = if resolve_calls.fetch_add(1, Ordering::SeqCst) == 0 {
                "93.184.216.34"
            } else {
                "127.0.0.1"
            };
            Ok(vec![SocketAddr::new(ip.parse().unwrap(), port)])
        });
        let addresses = admitted_addresses("change.example", 443, &dns).unwrap();
        let connected = Mutex::new(Vec::new());
        assert!(connect_vetted(&addresses, |address, _| {
            connected.lock().unwrap().push(*address);
            Err(fail())
        })
        .is_err());
        assert_eq!(
            *connected.lock().unwrap(),
            vec!["93.184.216.34:443".parse::<SocketAddr>().unwrap()]
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(admitted_addresses("change.example", 443, &dns).is_err());
    }
    #[test]
    fn every_dns_answer_must_be_public_and_the_expected_port() {
        for addresses in [
            vec![],
            vec!["93.184.216.34:443", "127.0.0.1:443"],
            vec!["93.184.216.34:22"],
        ] {
            let dns = pool(move |_, _| Ok(addresses.iter().map(|a| a.parse().unwrap()).collect()));
            assert!(admitted_addresses("public-looking.example", 443, &dns).is_err());
        }
    }
    #[test]
    fn slow_resolution_times_out_without_an_unbounded_replacement_worker() {
        let (release, wait) = mpsc::channel();
        let wait = Mutex::new(wait);
        let dns = pool(move |_, _| {
            wait.lock().unwrap().recv().unwrap();
            Ok(vec![])
        });
        let begin = Instant::now();
        assert_eq!(
            dns.resolve("slow.example".into(), 443, Duration::from_millis(30))
                .unwrap_err()
                .kind(),
            io::ErrorKind::TimedOut
        );
        assert!(begin.elapsed() < Duration::from_millis(300));
        assert_eq!(
            dns.resolve("another.example".into(), 443, Duration::from_millis(30))
                .unwrap_err()
                .kind(),
            io::ErrorKind::WouldBlock
        );
        assert_eq!(dns.active.load(Ordering::Acquire), 1);
        release.send(()).unwrap();
    }
    #[test]
    fn connection_permits_are_bounded_and_released_on_failure() {
        let active = Arc::new(AtomicUsize::new(0));
        let first = Permit::take(&active, 1).unwrap();
        assert!(Permit::take(&active, 1).is_err());
        drop(first);
        assert!(Permit::take(&active, 1).is_ok());
    }
    fn pair() -> (TcpStream, TcpStream) {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let outgoing = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (incoming, _) = listener.accept().unwrap();
        (incoming, outgoing)
    }
    #[test]
    fn header_deadline_is_absolute_even_when_client_trickles_bytes() {
        let (mut server, mut client) = pair();
        let worker = thread::spawn(move || {
            for _ in 0..10 {
                if client.write_all(b"x").is_err() {
                    break;
                }
                thread::sleep(Duration::from_millis(20));
            }
        });
        let begin = Instant::now();
        assert!(read_header(
            &mut server,
            &AtomicBool::new(false),
            begin + Duration::from_millis(60)
        )
        .is_err());
        assert!(begin.elapsed() < Duration::from_millis(250));
        drop(server);
        worker.join().unwrap();
    }
    #[test]
    fn relay_preserves_opaque_tls_bytes_and_stops_idle_streams() {
        let (client_side, mut browser) = pair();
        let (upstream_side, mut server) = pair();
        browser
            .set_read_timeout(Some(Duration::from_secs(1)))
            .unwrap();
        server
            .set_read_timeout(Some(Duration::from_secs(1)))
            .unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let relay_stop = stop.clone();
        let (finished, done) = mpsc::channel();
        let worker = thread::spawn(move || {
            let result = relay(client_side, upstream_side, &relay_stop);
            finished.send(result).unwrap();
        });
        let client_hello = [0x16, 0x03, 0x01, 0x00, 0x04, 0x01, 0, 0, 0];
        browser.write_all(&client_hello).unwrap();
        let mut received = [0; 9];
        server.read_exact(&mut received).unwrap();
        assert_eq!(received, client_hello);
        server.write_all(b"server-reply").unwrap();
        let mut response = [0; 12];
        browser.read_exact(&mut response).unwrap();
        assert_eq!(&response, b"server-reply");
        stop.store(true, Ordering::Release);
        done.recv_timeout(Duration::from_millis(250))
            .unwrap()
            .unwrap();
        worker.join().unwrap();
    }
}
