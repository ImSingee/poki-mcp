#[cfg(not(test))]
use super::connect_device;
use super::{
    InputMedia, NoDisplayService, NotSent, Request, Result, close_input, execute, execute_connected,
    video::VideoHub,
};
use std::sync::Arc;
use idevice::{
    remote_pairing::{
        PeerDevice, RemotePairingClient, RpPairingFile, RpPairingSocket,
        connect_tls_psk_tunnel_native,
    },
    rsd::RsdHandshake,
    tcp::handle::AdapterHandle,
};
use mdns_sd::{ServiceDaemon, ServiceEvent};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    io::Write,
    net::{IpAddr, SocketAddr},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    net::TcpStream,
};

#[derive(Clone, Deserialize)]
struct Config {
    id: String,
    host: String,
    port: u16,
    pairing_file: String,
}

impl Config {
    fn uses_bonjour(&self) -> bool {
        // A zone identifier may itself end in .local; numeric IPv6 remains numeric.
        let address = self
            .host
            .split_once('%')
            .map_or(self.host.as_str(), |(address, _)| address);
        if address.parse::<IpAddr>().is_ok() {
            return false;
        }
        let host = self.host.strip_suffix('.').unwrap_or(&self.host);
        host.to_ascii_lowercase().ends_with(".local")
    }
}

struct Control {
    client: RemotePairingClient<RpPairingSocket<TcpStream>>,
    peer: SocketAddr,
}

impl Control {
    async fn open_data_socket(&self, port: u16) -> std::io::Result<TcpStream> {
        let mut endpoint = self.peer;
        endpoint.set_port(port);
        TcpStream::connect(endpoint).await
    }
}

/// A fresh RemotePairing connection could not be established. Nothing later in the request ran,
/// so the daemon may rediscover the endpoint and retry an operation that was otherwise safe to retry.
struct RemoteConnectionFailure(Box<dyn std::error::Error + Send + Sync>);

impl std::fmt::Debug for RemoteConnectionFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        std::fmt::Debug::fmt(&self.0, f)
    }
}

impl std::fmt::Display for RemoteConnectionFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        std::fmt::Display::fmt(&self.0, f)
    }
}

impl std::error::Error for RemoteConnectionFailure {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(&*self.0)
    }
}

fn remote_connection_failed(error: &(dyn std::error::Error + Send + Sync + 'static)) -> bool {
    error.downcast_ref::<RemoteConnectionFailure>().is_some()
}

enum Transport {
    Local(String),
    Remote(Config),
}

struct Connection {
    adapter: AdapterHandle,
    rsd: RsdHandshake,
    rsd_port: u16,
    provider: Option<idevice::provider::UsbmuxdProvider>,
    media: Option<InputMedia>,
}

struct Session {
    transport: Transport,
    control: Option<Control>,
    connection: Option<Connection>,
    stream: Streaming,
}

/// The screen video of this helper's phone. Its subscribers keep the media session open, and
/// reopen it when it drops (`Session::maintain`).
#[derive(Default)]
struct Streaming {
    hub: Arc<VideoHub>,
    /// When a failed reopen may be tried again, and how long to wait after the next failure.
    retry_at: Option<tokio::time::Instant>,
    backoff: Duration,
    panels_checked_at: Option<tokio::time::Instant>,
    /// When the last restart finished, and how long after it an unanswered keyframe request may
    /// restart the session again (MEDIA_RESTART, doubling while requests keep coming).
    restarted_at: Option<tokio::time::Instant>,
    restart_gap: Duration,
    /// When maintenance runs next. Kept across requests: a client polling more often than
    /// STREAM_MAINTENANCE must not postpone it for ever.
    maintain_at: Option<tokio::time::Instant>,
    /// Whether a viewer was subscribed when last looked (`notice_viewers`).
    watched: bool,
}

/// While subscribed, the session checks its media this often.
const STREAM_MAINTENANCE: Duration = Duration::from_millis(500);
/// A phone with several panels is asked which one is active this often while subscribed.
const PANEL_CHECK: Duration = Duration::from_secs(2);
/// An unanswered keyframe request restarts the media session at most this long after the previous
/// restart finished. Each further restart for keyframes doubles the gap, up to MEDIA_RESTART_MAX,
/// and while input is being sent through the session (within INPUT_MEDIA_HOLD of the last input)
/// the gap is MEDIA_RESTART_MAX: a subscriber that keeps losing its place cannot keep restarting
/// the session input depends on, and each restart costs the next input a reopen and its warmup.
/// A minute with no restart and no request outstanding starts again at MEDIA_RESTART.
const MEDIA_RESTART: Duration = Duration::from_secs(5);
const MEDIA_RESTART_MAX: Duration = Duration::from_secs(60);
/// Why the screen is not live, for the subscribers' status records.
const MEDIA_RESTARTING: &str = "The iPhone's screen video is restarting.";
const MEDIA_STOPPED: &str = "The iPhone's screen video stopped.";

impl Session {
    async fn connect(&mut self) -> Result<()> {
        let config = match &self.transport {
            Transport::Local(udid) => {
                // Without a phone, tests hand out tunnels they can unplug.
                #[cfg(test)]
                let connection = tests::connect_local(udid).await?;
                #[cfg(not(test))]
                let connection = {
                    let (adapter, rsd, rsd_port, provider) = connect_device(udid).await?;
                    Connection {
                        adapter,
                        rsd,
                        rsd_port,
                        provider: Some(provider),
                        media: None,
                    }
                };
                self.connection = Some(connection);
                return Ok(());
            }
            Transport::Remote(config) => config,
        };
        if self.control.is_none() {
            let socket = dial(&config.host, config.port).await.map_err(|failure| {
                unreachable_message(&failure, cfg!(target_os = "macos"), std::process::id())
            })?;
            socket.set_nodelay(true)?;
            let peer = socket.peer_addr()?;
            let pairing_bytes = tokio::fs::read(&config.pairing_file).await?;
            let sending_host =
                pairing_sending_host(&pairing_bytes).unwrap_or_else(|| "poki-mcp".into());
            let mut control = RemotePairingClient::new(RpPairingSocket::new(socket), &sending_host);
            let mut record = RpPairingFile::from_bytes(&pairing_bytes)?;
            control.attempt_pair_verify().await?;
            // Never fall back to pairing or request consent during an ordinary operation.
            control.validate_pairing(&mut record).await?;
            self.control = Some(Control {
                client: control,
                peer,
            });
        }
        let control = self.control.as_mut().unwrap();
        let port = match control.client.create_tcp_listener().await {
            Ok(port) => port,
            Err(error) => {
                self.control = None;
                return Err(format!("The remote pairing control connection closed: {error}. Reconnect the iPhone to Wi-Fi, then reconnect the device.").into());
            }
        };
        // Use the authenticated control peer, including its IPv6 scope. A
        // second hostname lookup could select a different address mid-session.
        let socket = control.open_data_socket(port).await
            .map_err(|_| "The iPhone refused a new tunnel. Reconnect it to Wi-Fi, then reconnect the device.")?;
        socket.set_nodelay(true)?;
        let tunnel = connect_tls_psk_tunnel_native(socket, control.client.encryption_key()).await?;
        let info = tunnel.info.clone();
        let mut adapter = idevice::tcp::adapter::Adapter::new(
            Box::new(tunnel.into_inner()),
            info.client_address.parse()?,
            info.server_address.parse()?,
        )
        .to_async_handle();
        let rsd = RsdHandshake::new(adapter.connect(info.server_rsd_port).await?).await?;
        if rsd
            .properties
            .get("UniqueDeviceID")
            .and_then(plist::Value::as_string)
            != Some(config.id.as_str())
        {
            return Err("Remote device identity does not match the configured iPhone".into());
        }
        self.connection = Some(Connection {
            adapter,
            rsd,
            rsd_port: info.server_rsd_port,
            provider: None,
            media: None,
        });
        Ok(())
    }

    fn input_media_deadline(&self) -> Option<tokio::time::Instant> {
        let media = self.connection.as_ref()?.media.as_ref()?;
        if media.streaming() {
            return None;
        }
        Some(media.release_at)
    }

    /// Ends the input hold. The media session stays open while someone watches the screen.
    async fn release_input(&mut self) -> Result<()> {
        if self.stream.hub.subscribers() > 0 {
            return Ok(());
        }
        self.close_media().await
    }

    async fn close_media(&mut self) -> Result<()> {
        if let Some(connection) = &mut self.connection {
            close_input(&mut connection.media).await?;
        }
        Ok(())
    }

    /// A new subscriber, counted before the media opens so nothing releases it while it starts.
    /// Without a live media session the cached frames are an earlier session's screen: they are
    /// dropped, so the subscriber starts at the new session's first picture, not at stale controls.
    fn watch(&mut self) -> crate::video::Subscription {
        let live = self
            .connection
            .as_ref()
            .and_then(|c| c.media.as_ref())
            .is_some_and(InputMedia::alive);
        if !live {
            self.stream.hub.media_started();
        }
        self.stream.hub.subscribe()
    }

    /// Opens the tunnel and the media session the screen video comes from, if not open yet.
    async fn ensure_media(&mut self) -> Result<()> {
        if self
            .connection
            .as_ref()
            .and_then(|c| c.media.as_ref())
            .is_some_and(|m| !m.alive())
        {
            let _ = self.close_media().await;
        }
        if self.connection.is_none() {
            self.open().await?;
        }
        let connection = self.connection.as_mut().unwrap();
        if connection.media.is_none() {
            let started = tokio::time::timeout(
                Duration::from_secs(25),
                InputMedia::connect(&mut connection.adapter, &mut connection.rsd, &self.stream.hub),
            )
            .await
            .unwrap_or_else(|_| Err("Starting the screen video timed out".into()));
            let error = match started {
                Ok(media) => {
                    connection.media = Some(media);
                    self.stream.hub.clear_keyframe_request();
                    return Ok(());
                }
                Err(error) => error,
            };
            // A tunnel that died (a pulled cable, a phone gone from Wi-Fi) is dropped, so the next
            // attempt builds a new one; a live tunnel that only refused the service is kept, as the
            // request path does.
            let closed = connection.adapter.bind_udp(0).await.is_err()
                || (socket_failure(error.as_ref())
                    && connection.adapter.connect(connection.rsd_port).await.is_err());
            if closed {
                self.connection = None;
                if matches!(&self.transport, Transport::Remote(config) if config.uses_bonjour()) {
                    self.control = None;
                }
            }
            return Err(error);
        }
        Ok(())
    }

    /// The last viewer leaving releases the session VIEWER_RELEASE later, whenever the last input
    /// was: closing the panel frees the camera and microphone at once, not after an input hold.
    fn notice_viewers(&mut self) {
        let watched = self.stream.hub.subscribers() > 0;
        if self.stream.watched
            && !watched
            && let Some(media) = self.connection.as_mut().and_then(|c| c.media.as_mut())
        {
            media.release_at = tokio::time::Instant::now() + VIEWER_RELEASE;
        }
        self.stream.watched = watched;
    }

    /// When the subscribed stream next needs looking after.
    fn maintenance_due(&mut self) -> Option<tokio::time::Instant> {
        if self.stream.hub.subscribers() == 0 {
            self.stream.maintain_at = None;
            return None;
        }
        let now = tokio::time::Instant::now();
        let at = *self
            .stream
            .maintain_at
            .get_or_insert(now + STREAM_MAINTENANCE);
        Some(match self.stream.retry_at {
            Some(retry) if retry > at => retry,
            _ => at,
        })
    }

    /// While someone watches: reopens a media session that dropped (with backoff), restarts one
    /// whose keyframe request went unanswered (a new session starts with a key frame), and
    /// follows a fold or panel switch to the active panel.
    async fn maintain(&mut self) {
        if self.stream.hub.subscribers() == 0 {
            return;
        }
        let now = tokio::time::Instant::now();
        self.stream.maintain_at = Some(now + STREAM_MAINTENANCE);
        // A minute with no restart and nothing asked: the next restart is a first one again.
        if !self.stream.hub.keyframe_wanted()
            && self
                .stream
                .restarted_at
                .is_some_and(|at| now.duration_since(at) >= MEDIA_RESTART_MAX)
        {
            self.stream.restarted_at = None;
        }
        let first = self.stream.restarted_at.is_none();
        let input_held = self
            .connection
            .as_ref()
            .and_then(|c| c.media.as_ref())
            .is_some_and(|media| media.release_at > now);
        let backoff = self.stream.restart_gap.max(MEDIA_RESTART);
        let gap = if input_held { MEDIA_RESTART_MAX } else { backoff };
        let keyframe = self.stream.hub.keyframe_overdue(now)
            && self
                .stream
                .restarted_at
                .is_none_or(|at| now.duration_since(at) >= gap);
        let mut restart = keyframe;
        if let Some(connection) = self.connection.as_mut()
            && let Some(media) = connection.media.as_ref()
            && super::display::several_known(&connection.rsd)
            && self
                .stream
                .panels_checked_at
                .is_none_or(|at| now.duration_since(at) >= PANEL_CHECK)
        {
            self.stream.panels_checked_at = Some(now);
            let shown = media.display_id;
            if let Ok(display) =
                super::display::active(&mut connection.adapter, &connection.rsd).await
                && super::display::route(display.as_ref()).media_display != shown
            {
                restart = true;
            }
        }
        if restart {
            // Told before closing: reopening can take as long as building a tunnel. The first
            // frame of the new session tells subscribers it is live again.
            self.stream.hub.media_down(MEDIA_RESTARTING);
            let _ = self.close_media().await;
        }
        self.reopen_media(now).await;
        if restart {
            // Counted from the end: a slow reopen is not followed by another restart at once.
            self.stream.restarted_at = Some(tokio::time::Instant::now());
            if keyframe {
                self.stream.restart_gap = if first {
                    MEDIA_RESTART
                } else {
                    (backoff * 2).min(MEDIA_RESTART_MAX)
                };
            }
        }
    }

    /// Reopens a watched screen's media session that is not delivering, unless a failed reopen
    /// is still backing off.
    async fn reopen_media(&mut self, now: tokio::time::Instant) {
        let healthy = self
            .connection
            .as_ref()
            .and_then(|c| c.media.as_ref())
            .is_some_and(InputMedia::alive);
        if healthy {
            return;
        }
        // The session stopped delivering (its tunnel died, the phone left Wi-Fi) while the
        // subscriptions stay open: they hear it from the status, not from a closed stream.
        if !matches!(self.stream.hub.status(), crate::video::MediaStatus::Down(_)) {
            self.stream.hub.media_down(MEDIA_STOPPED);
        }
        if self.stream.retry_at.is_some_and(|at| at > now) {
            return;
        }
        match Box::pin(self.ensure_media()).await {
            Ok(()) => {
                self.stream.retry_at = None;
                self.stream.backoff = Duration::ZERO;
            }
            Err(error) => {
                self.stream.hub.media_down(format!("{MEDIA_STOPPED} {error}"));
                self.stream.backoff = (self.stream.backoff * 2)
                    .clamp(Duration::from_secs(1), Duration::from_secs(5));
                self.stream.retry_at = Some(tokio::time::Instant::now() + self.stream.backoff);
            }
        }
    }

    async fn request(&mut self, request: Value) -> Result<Value> {
        self.notice_viewers();
        if self
            .input_media_deadline()
            .is_some_and(|deadline| tokio::time::Instant::now() >= deadline)
        {
            let _ = self.release_input().await;
        }
        if request["op"] == "release_input" {
            self.release_input().await?;
            return Ok(json!({"released":true}));
        }
        if request["op"] == "media_keyframe" {
            // Answered by the pump (PLI and FIR, at most once a second). A phone that ignores it
            // gets a restarted media session from `maintain`.
            let open = self
                .connection
                .as_ref()
                .and_then(|c| c.media.as_ref())
                .is_some_and(InputMedia::alive);
            if open {
                self.stream.hub.want_keyframe();
            }
            return Ok(json!({"requested":open,"subscribers":self.stream.hub.subscribers()}));
        }
        if request["op"] == "ddi_status" || request["op"] == "install_ddi" {
            return self.developer_disk_image(&request).await;
        }
        let action = if request["op"] == "connect" || request["op"] == "reconnect" {
            None
        } else {
            let parsed: Result<Request> =
                serde_json::from_value(request.clone()).map_err(Into::into);
            let action = match parsed.and_then(|action| action.validate().map(|()| action)) {
                Ok(action) => action,
                Err(error) => return refused_reply(&request, error),
            };
            if matches!(
                action,
                Request::InstallApp { .. } | Request::UninstallApp { .. }
            ) {
                let _ = self.release_input().await;
                return match &self.transport {
                    Transport::Local(udid) => execute(udid, action).await,
                    Transport::Remote(_) => {
                        Err("App installation over remote pairing is not supported".into())
                    }
                };
            }
            Some(action)
        };
        let Some(action) = action else {
            // Keep the working tunnel until its replacement has actually connected.
            // A failed reconnect must not destroy the only usable cellular session.
            if self.connection.is_none() || request["op"] == "reconnect" {
                let _ = self.close_media().await;
                if request["op"] == "reconnect"
                    && matches!(&self.transport, Transport::Remote(config) if config.uses_bonjour())
                {
                    self.control = None;
                }
                self.open().await?;
            }
            return Ok(
                json!({"connected":true,"transport":match &self.transport { Transport::Local(_) => "local", Transport::Remote(_) => "remote_pairing" },"device":match &self.transport { Transport::Local(id) => id, Transport::Remote(config) => &config.id }}),
            );
        };
        let local_read = matches!(self.transport, Transport::Local(_)) && action.read_only();
        // A tunnel can die while the helper idles: a pulled cable or a restarted phone leaves its adapter closed.
        // Until an input is written nothing can repeat, so the request rebuilds a closed tunnel once and tries again.
        let mut fresh = false;
        loop {
            if self.connection.is_none() {
                if let Err(error) = self.open().await {
                    return unsent_reply(&action, error);
                }
                fresh = true;
            }
            let hub = self.stream.hub.clone();
            let Connection {
                adapter,
                rsd,
                rsd_port,
                provider,
                media,
            } = self.connection.as_mut().unwrap();
            let result = tokio::time::timeout(
                Duration::from_secs(90),
                execute_connected(
                    adapter,
                    rsd,
                    provider
                        .as_ref()
                        .map(|p| p as &dyn idevice::provider::IdeviceProvider),
                    action.clone(),
                    media,
                    &hub,
                ),
            )
            .await;
            let error = match result {
                Ok(Ok(value)) => {
                    if self
                        .input_media_deadline()
                        .is_some_and(|deadline| tokio::time::Instant::now() >= deadline)
                    {
                        let _ = self.release_input().await;
                    }
                    return Ok(value);
                }
                Ok(Err(error)) => error,
                Err(_) => "Remote operation timed out".into(),
            };
            // A failed request resets the media session, unless someone watches the screen
            // through it; a dead tunnel below drops it either way.
            if !media.as_ref().is_some_and(InputMedia::streaming) {
                let _ = close_input(media).await;
            }
            // A service or file error does not imply the shared tunnel died.
            // bind_udp checks the adapter task locally without opening a phone service.
            // A phone that vanished without a reset leaves the adapter running, so a socket error also
            // asks the phone for its RSD port.
            let closed = adapter.bind_udp(0).await.is_err()
                || (socket_failure(error.as_ref()) && adapter.connect(*rsd_port).await.is_err());
            let not_sent = error.is::<NotSent>();
            // Only a dead tunnel is replaced. A live one stays, since a cellular replacement may be refused.
            if closed {
                self.connection = None;
                // Hostname mode must resolve again rather than dial the old
                // control peer. Preserve legacy IP/Tailscale control reuse.
                if matches!(&self.transport, Transport::Remote(config) if config.uses_bonjour()) {
                    self.control = None;
                }
                if (not_sent || action.read_only()) && !fresh {
                    continue;
                }
            }
            if not_sent || (closed && action.read_only()) {
                return unsent_reply(&action, error);
            }
            // Delivery can be ambiguous: the caller must inspect, never replay automatically.
            if local_read {
                return Err(error);
            }
            return Err(format!(
                "{error}. Input may have been delivered; inspect the screen before retrying."
            )
            .into());
        }
    }

    // ddi_status and install_ddi (ddi.rs). Neither sends input. An installation adds services the
    // current handshake does not list, so the tunnel is reopened afterwards and the reply reports
    // displayservice as the phone now offers it.
    async fn developer_disk_image(&mut self, request: &Value) -> Result<Value> {
        let install = request["op"] == "install_ddi";
        let restore_dir = request["restore_dir"].as_str().map(str::to_owned);
        if install
            && !restore_dir
                .as_deref()
                .is_some_and(|dir| dir.starts_with('/'))
        {
            return Err(
                "install_ddi needs restore_dir: an absolute path to the image directory.".into(),
            );
        }
        let force = request["force"].as_bool().unwrap_or(false);
        // Only an installation disturbs the phone's input session; a status read leaves it open.
        if install {
            let _ = self.release_input().await;
        }
        if self.connection.is_none() {
            self.open().await?;
        }
        let Connection { adapter, rsd, .. } = self.connection.as_mut().unwrap();
        if !install {
            let services_only = request["services_only"].as_bool().unwrap_or(false);
            return Ok(super::ddi::status(adapter, rsd, services_only).await);
        }
        let mut reply = tokio::time::timeout(
            Duration::from_secs(15 * 60),
            super::ddi::install(adapter, rsd, restore_dir.as_deref().unwrap(), force),
        )
        .await
        .unwrap_or_else(|_| json!({"installed": false, "stage": "install", "error": "Installing the developer disk image did not finish within 15 minutes."}));
        if reply["installed"] == true && reply["already"] != true {
            self.connection = None;
            if matches!(&self.transport, Transport::Remote(config) if config.uses_bonjour()) {
                self.control = None;
            }
            self.open().await?;
        }
        let rsd = &self.connection.as_ref().unwrap().rsd;
        reply["display_service"] = json!(rsd.services.contains_key(super::ddi::DISPLAY_SERVICE));
        Ok(reply)
    }

    async fn open(&mut self) -> Result<()> {
        let connected = match tokio::time::timeout(Duration::from_secs(25), self.connect()).await {
            Ok(connected) => connected,
            Err(timeout) => Err(timeout.into()),
        };
        if connected.is_err() {
            self.control = None;
        }
        match connected {
            Err(error) if matches!(self.transport, Transport::Remote(_)) => {
                Err(RemoteConnectionFailure(error).into())
            }
            connected => connected,
        }
    }
}

// Tries every resolved address in order, as a host-and-port connect does, but keeps
// each address's OS error: the last error alone cannot tell routing from policy.
/// Why no address of the iPhone could be dialed.
struct DialFailure {
    attempts: String,
    /// Some attempt failed with EHOSTUNREACH ("No route to host").
    host_unreachable: bool,
    /// Some address answered that nothing listens on the port.
    refused: bool,
}

/// One address either accepts or rejects TCP quickly on a LAN or tailnet. Without a bound here,
/// a stale link-local address can consume the whole 25-second session budget before Bonjour
/// rediscovery even starts.
const TCP_CONNECT: Duration = Duration::from_secs(5);

async fn dial(host: &str, port: u16) -> std::result::Result<TcpStream, DialFailure> {
    let failed = |attempts| DialFailure {
        attempts,
        host_unreachable: false,
        refused: false,
    };
    let addresses = tokio::net::lookup_host((host, port))
        .await
        .map_err(|error| failed(format!("{host} did not resolve: {error}")))?;
    let mut attempts = Vec::new();
    let mut host_unreachable = false;
    let mut refused = false;
    for address in addresses {
        match tokio::time::timeout(TCP_CONNECT, TcpStream::connect(address)).await {
            Ok(Ok(socket)) => return Ok(socket),
            Ok(Err(error)) => {
                host_unreachable |= error.raw_os_error() == Some(libc::EHOSTUNREACH);
                refused |= error.kind() == std::io::ErrorKind::ConnectionRefused;
                attempts.push(format!("{}: {error}", endpoint(address)));
            }
            Err(_) => attempts.push(format!(
                "{}: connecting timed out after {} seconds",
                endpoint(address),
                TCP_CONNECT.as_secs()
            )),
        }
    }
    if attempts.is_empty() {
        return Err(failed(format!("{host} resolved to no address")));
    }
    Err(DialFailure {
        attempts: attempts.join("; "),
        host_unreachable,
        refused,
    })
}

/// The error for a RemotePairing dial that reached no address of the iPhone. On macOS, "No route
/// to host" can also mean this process lost Local Network access: macOS grants it to the app that
/// started the Poki service, and a service left running after that app quit has been seen to get
/// EHOSTUNREACH for an iPhone other programs reach. `helper` is this process's pid.
fn unreachable_message(failure: &DialFailure, macos: bool, helper: u32) -> String {
    let mut message = format!(
        "Remote pairing is unreachable ({}). Keep the iPhone unlocked and check its configured address or Bonjour name; for Tailscale, keep both devices connected.",
        failure.attempts
    );
    if macos && failure.host_unreachable {
        message.push_str(&format!(
            " If other programs on this Mac reach the iPhone, the Poki service may have lost macOS Local Network access after the app that started it quit: stop the Poki daemon and this RemotePairing helper (pid {helper}); both start again on the next call."
        ));
    }
    message
}

// Names an IPv6 scope by its interface, so a link-local attempt shows which network it used.
fn endpoint(address: SocketAddr) -> String {
    let SocketAddr::V6(v6) = address else {
        return address.to_string();
    };
    match (v6.scope_id() != 0).then(|| interface_name(v6.scope_id())).flatten() {
        Some(interface) => format!("[{}%{interface}]:{}", v6.ip(), v6.port()),
        None => address.to_string(),
    }
}

/// The name of the interface with this index, such as `en0` or `wlan0`.
pub(crate) fn interface_name(index: u32) -> Option<String> {
    let mut name = [0 as libc::c_char; libc::IF_NAMESIZE];
    if unsafe { libc::if_indextoname(index, name.as_mut_ptr()) }.is_null() {
        return None;
    }
    Some(
        unsafe { std::ffi::CStr::from_ptr(name.as_ptr()) }
            .to_string_lossy()
            .into_owned(),
    )
}

fn socket_failure(error: &(dyn std::error::Error + Send + Sync + 'static)) -> bool {
    match error.downcast_ref::<NotSent>() {
        Some(NotSent(error)) => socket_failure(error.as_ref()),
        None => {
            error.is::<std::io::Error>()
                || matches!(
                    error.downcast_ref::<idevice::IdeviceError>(),
                    Some(idevice::IdeviceError::Socket(_))
                )
        }
    }
}

// The reply for a request whose input never reached the phone.
fn unsent_reply(
    action: &Request,
    error: Box<dyn std::error::Error + Send + Sync>,
) -> Result<Value> {
    let connection_failed = remote_connection_failed(error.as_ref());
    match action {
        Request::LaunchApp(_) => {
            let mut reply = super::apps::not_sent(error);
            if connection_failed {
                reply["reason"] = "remote_connection_failed".into();
            }
            Ok(reply)
        }
        Request::Configuration { .. } => Err(error),
        action if action.read_only() => Err(error),
        action => {
            let refused = error
                .downcast_ref::<NotSent>()
                .is_some_and(|error| error.0.is::<super::passcode::Refusal>());
            // enter_passcode is for a locked iPhone: never tell the agent to keep it unlocked.
            let instruction = match action {
                Request::EnterPasscode { .. } if refused => super::passcode::REFUSED_INSTRUCTION,
                Request::EnterPasscode { .. } => {
                    "Nothing reached the iPhone, so nothing was typed. Keep it connected, then call enter_passcode again."
                }
                _ => "Nothing reached the iPhone. Keep it connected and unlocked, then retry.",
            };
            let mut reply = json!({"isError":true,"outcome":"not_sent","stop_reason":"error","sent":false,"screen_change_verified":false,"error":error.to_string(),"instruction":instruction});
            if error
                .downcast_ref::<NotSent>()
                .is_some_and(|error| error.0.is::<NoDisplayService>())
            {
                reply["reason"] = "display_service_missing".into();
            } else if connection_failed {
                reply["reason"] = "remote_connection_failed".into();
            }
            Ok(reply)
        }
    }
}

// The reply for a request refused before connecting, so before anything could reach the phone.
fn refused_reply(
    request: &Value,
    error: Box<dyn std::error::Error + Send + Sync>,
) -> Result<Value> {
    match request["op"].as_str() {
        Some("launch_app") => Ok(super::apps::not_sent(error)),
        // Reads, settings and app installs report a refusal as an error, as they report any other failure.
        Some(
            "ax_tree" | "screenshot" | "device_info" | "display_info" | "list_apps"
            | "configuration" | "install_app" | "uninstall_app",
        ) => Err(error),
        _ => Ok(
            json!({"isError":true,"outcome":"not_sent","stop_reason":"error","sent":false,"screen_change_verified":false,"error":error.to_string(),"instruction":"Nothing was sent to the iPhone: the helper refused this request before any input. Correct the request before retrying."}),
        ),
    }
}

/// The Bonjour service iOS advertises for an already paired RemotePairing device.
/// Poki queries it directly over multicast DNS; Linux does not need Avahi or another
/// system discovery daemon for this recovery path.
const REMOTE_PAIRING_SERVICE_TYPE: &str = "_remotepairing._tcp.local.";
/// Maximum browse window after a cached endpoint fails. Responses usually arrive in a few
/// milliseconds on a LAN, but multicast answers can be lost; this covers the query
/// retransmissions mDNS-sd sends through the seventh second. When the pairing record has an
/// altIRK, browsing stops as soon as its cryptographically matching advertisement resolves.
const REDISCOVERY_BROWSE: Duration = Duration::from_secs(8);
/// Each candidate must pair-verify, open a tunnel, finish RSD and match the configured UDID
/// within this time. Several candidates share REDISCOVERY_TOTAL.
const REDISCOVERY_VERIFY: Duration = Duration::from_secs(8);
const REDISCOVERY_TOTAL: Duration = Duration::from_secs(24);
const REDISCOVERY_MAX_CANDIDATES: usize = 12;

#[derive(Clone)]
struct DiscoveryCandidate {
    host: String,
    port: u16,
    bonjour_host: String,
    authenticated: bool,
}

fn host_port(host: &str, port: u16) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

fn authenticated_service(service: &mdns_sd::ResolvedService, alt_irk: Option<&[u8]>) -> bool {
    let identifier = service.get_property_val_str("identifier");
    let auth_tag = service.get_property_val_str("authTag");
    match (alt_irk, identifier, auth_tag) {
        (Some(alt_irk), Some(identifier), Some(auth_tag)) => {
            PeerDevice::validate_auth_tag(alt_irk, identifier, auth_tag)
        }
        _ => false,
    }
}

/// Resolved services by full name. Browsing is bounded even when nothing answers; shutdown is
/// bounded too so recovery cannot hang inside the mDNS daemon. A resolved advertisement whose
/// authTag matches the pairing record ends the window early: it is the candidate recovery needs,
/// and waiting for the whole window would only add latency. Its endpoint is still verified by
/// pair-verify, tunnel/RSD and UDID before it is cached.
async fn browse_remote_pairing(alt_irk: Option<&[u8]>) -> Result<Vec<mdns_sd::ResolvedService>> {
    let mdns = ServiceDaemon::new()?;
    let receiver = mdns.browse(REMOTE_PAIRING_SERVICE_TYPE)?;
    let deadline = tokio::time::Instant::now() + REDISCOVERY_BROWSE;
    let mut services = std::collections::HashMap::new();
    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            break;
        }
        match tokio::time::timeout_at(deadline, receiver.recv_async()).await {
            Ok(Ok(ServiceEvent::ServiceResolved(service))) => {
                let authenticated = authenticated_service(&service, alt_irk);
                services.insert(service.fullname.clone(), (*service).clone());
                if authenticated {
                    break;
                }
            }
            Ok(Ok(_)) => {}
            Ok(Err(_)) | Err(_) => break,
        }
    }
    if let Ok(done) = mdns.shutdown() {
        let _ =
            tokio::task::spawn_blocking(move || done.recv_timeout(Duration::from_secs(2))).await;
    }
    Ok(services.into_values().collect())
}

/// Addresses in the order worth trying: ordinary IPv4 first, then global IPv6, then scoped
/// link-local IPv6. The `.local` SRV host is only a fallback: relying on the system resolver
/// would reintroduce the Avahi dependency this direct mDNS recovery avoids.
fn candidate_hosts(service: &mdns_sd::ResolvedService) -> Vec<String> {
    let rank = |address: &&mdns_sd::ScopedIp| {
        if address.is_loopback() {
            3
        } else if address.is_ipv4() {
            0
        } else if matches!(address.to_ip_addr(), IpAddr::V6(ip) if ip.is_unicast_link_local()) {
            2
        } else {
            1
        }
    };
    let mut addresses: Vec<_> = service.addresses.iter().collect();
    addresses.sort_by_key(rank);
    let mut hosts = Vec::new();
    for address in addresses {
        let host = address.to_string();
        if !hosts.contains(&host) {
            hosts.push(host);
        }
    }
    if hosts.is_empty() && !service.host.is_empty() {
        hosts.push(service.host.trim_end_matches('.').to_string());
    }
    hosts
}

/// Bonjour data selects candidates; it never authenticates them. `authenticated` means the
/// advertisement's authTag matched the device altIRK stored in the existing pairing record, so
/// it is tried first. Even then the endpoint is cached only after pair-verify, tunnel/RSD and
/// the configured UDID all succeed. Without altIRK every advertised device remains only a
/// candidate and is contacted in turn; wrong devices reject the pairing record cryptographically.
fn discovery_candidates(
    services: &[mdns_sd::ResolvedService],
    alt_irk: Option<&[u8]>,
    current_host: &str,
) -> Vec<DiscoveryCandidate> {
    let mut candidates: Vec<DiscoveryCandidate> = Vec::new();
    for service in services {
        let authenticated = authenticated_service(service, alt_irk);
        for host in candidate_hosts(service) {
            if let Some(existing) = candidates
                .iter_mut()
                .find(|candidate| candidate.host == host && candidate.port == service.port)
            {
                // The same endpoint can appear in overlapping resolutions; one authenticated
                // advertisement is enough to try it before unauthenticated endpoints.
                existing.authenticated |= authenticated;
                continue;
            }
            candidates.push(DiscoveryCandidate {
                host,
                port: service.port,
                bonjour_host: service.host.trim_end_matches('.').to_string(),
                authenticated,
            });
        }
    }
    candidates.sort_by_key(|candidate| {
        (
            !candidate.authenticated,
            candidate.host != current_host,
            candidate.host.contains('%'),
        )
    });
    candidates.truncate(REDISCOVERY_MAX_CANDIDATES);
    candidates
}

/// The production connection check itself, run against one candidate endpoint. A TCP connect
/// or pair-verify alone is not enough: the tunnel, RSD handshake and configured UDID must all
/// succeed before the endpoint may replace the cache.
async fn verify_candidate(config: &Config, candidate: &DiscoveryCandidate) -> Result<()> {
    let mut trial = config.clone();
    trial.host = candidate.host.clone();
    trial.port = candidate.port;
    let mut session = Session {
        transport: Transport::Remote(trial),
        control: None,
        connection: None,
        stream: Streaming::default(),
    };
    session.connect().await
}

fn pair_verify_failed(error: &(dyn std::error::Error + Send + Sync + 'static)) -> bool {
    error
        .downcast_ref::<idevice::IdeviceError>()
        .is_some_and(|error| {
            matches!(
                error,
                idevice::IdeviceError::RemotePairing(
                    idevice::remote_pairing::errors::RemotePairingError::PairVerifyFailed
                )
            )
        })
}

fn validation_stage(error: &(dyn std::error::Error + Send + Sync + 'static)) -> &'static str {
    let text = error.to_string();
    if pair_verify_failed(error)
        || text == "Remote device identity does not match the configured iPhone"
    {
        "pairing_verification_failed"
    } else if text.starts_with("Remote pairing is unreachable") {
        "endpoint_unreachable"
    } else {
        "service_not_ready"
    }
}

fn write_config_cache(path: &str, host: &str, port: u16) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let mut config: Value = serde_json::from_slice(&std::fs::read(path)?)?;
    config["host"] = host.into();
    config["port"] = port.into();
    let temporary = format!("{path}.{}.tmp", std::process::id());
    std::fs::write(&temporary, serde_json::to_vec(&config)?)?;
    std::fs::set_permissions(&temporary, std::fs::Permissions::from_mode(0o600))?;
    std::fs::rename(&temporary, path)?;
    Ok(())
}

fn failure_reason(attempts: &[Value]) -> &'static str {
    let stage = |wanted| {
        attempts
            .iter()
            .any(|attempt| attempt["stage"].as_str() == Some(wanted))
    };
    if stage("service_not_ready") {
        "service_not_ready"
    } else if stage("pairing_verification_failed") {
        "pairing_verification_failed"
    } else if stage("endpoint_timeout") {
        "endpoint_timeout"
    } else {
        "endpoint_unreachable"
    }
}

fn failure_message(reason: &str, authenticated_candidates: usize, alt_irk: bool) -> String {
    let mut message = match reason {
        "service_not_ready" => "A Bonjour candidate was reached, but its device services were not ready after the saved pairing record was verified.".to_string(),
        "pairing_verification_failed" => "Bonjour services were discovered, but none accepted the saved RemotePairing record. The pairing may have been removed on the iPhone; no new pairing was started.".to_string(),
        "endpoint_timeout" => "Bonjour services were discovered, but connecting to their current endpoints timed out.".to_string(),
        _ => "Bonjour services were discovered, but none of their current endpoints accepted a TCP connection.".to_string(),
    };
    if authenticated_candidates == 0 {
        message.push_str(if alt_irk {
            " No advertisement matched the pairing record's Bonjour identity; neither a matching device name nor a matching address was treated as proof of identity."
        } else {
            " This pairing record has no device altIRK, so advertisements could not be prefiltered; pair-verify remained mandatory before caching any endpoint."
        });
    }
    message
}

/// Rediscovers one registered RemotePairing device and updates only its connection cache.
/// The pairing record remains the identity: this command never starts pairing and never deletes
/// a record that candidates reject. It prints a JSON report for the daemon, including why no
/// cache update was safe when `rediscovered` is false.
pub async fn rediscover(path: &str) -> Result<Value> {
    let bytes = std::fs::read(path)?;
    let config: Config = serde_json::from_slice(&bytes)?;
    let pairing_bytes = std::fs::read(&config.pairing_file)?;
    let pairing = RpPairingFile::from_bytes(&pairing_bytes)?;
    let alt_irk = pairing.alt_irk().map(ToOwned::to_owned);

    let services = match browse_remote_pairing(alt_irk.as_deref()).await {
        Ok(services) => services,
        Err(error) => {
            return Ok(json!({
                "rediscovered": false,
                "reason": "bonjour_unavailable",
                "error": format!("Bonjour discovery could not run: {error}. Poki queries multicast DNS directly and does not require Avahi; check that multicast traffic and UDP port 5353 are not blocked."),
            }));
        }
    };
    if services.is_empty() {
        return Ok(json!({
            "rediscovered": false,
            "reason": "no_bonjour_service",
            "error": "No _remotepairing._tcp Bonjour service was discovered. Keep the iPhone unlocked on the same LAN as this host; Bonjour does not cross Tailscale or most routed networks.",
            "services": 0,
        }));
    }

    let candidates = discovery_candidates(&services, alt_irk.as_deref(), &config.host);
    if candidates.is_empty() {
        return Ok(json!({
            "rediscovered": false,
            "reason": "no_usable_bonjour_endpoint",
            "error": format!("{} _remotepairing._tcp Bonjour service(s) were discovered, but none had a usable SRV host, port and address.", services.len()),
            "services": services.len(),
        }));
    }

    let authenticated = candidates
        .iter()
        .filter(|candidate| candidate.authenticated)
        .count();
    let deadline = tokio::time::Instant::now() + REDISCOVERY_TOTAL;
    let mut attempts = Vec::new();
    for candidate in &candidates {
        if tokio::time::Instant::now() >= deadline {
            break;
        }
        let endpoint = host_port(&candidate.host, candidate.port);
        let verify_until =
            std::cmp::min(tokio::time::Instant::now() + REDISCOVERY_VERIFY, deadline);
        let validation =
            tokio::time::timeout_at(verify_until, verify_candidate(&config, candidate)).await;
        match validation {
            Ok(Ok(())) => {
                write_config_cache(path, &candidate.host, candidate.port)?;
                return Ok(json!({
                    "rediscovered": true,
                    "host": candidate.host,
                    "port": candidate.port,
                    "bonjour_host": candidate.bonjour_host,
                    "identity": if candidate.authenticated { "bonjour_auth_tag_and_pair_verify" } else { "pair_verify" },
                    "services": services.len(),
                    "candidates": candidates.len(),
                    "attempts": attempts.len() + 1,
                }));
            }
            Ok(Err(error)) => {
                attempts.push(json!({
                    "endpoint": endpoint,
                    "stage": validation_stage(error.as_ref()),
                    "error": error.to_string(),
                }));
            }
            Err(_) => {
                attempts.push(json!({
                    "endpoint": endpoint,
                    "stage": "endpoint_timeout",
                    "error": "Connecting to this endpoint timed out before its device services were ready.",
                }));
            }
        }
    }

    let reason = if attempts.is_empty() {
        "verification_incomplete"
    } else {
        failure_reason(&attempts)
    };
    let error = if attempts.is_empty() {
        "Bonjour candidates were discovered, but verification did not finish within the recovery time limit.".to_string()
    } else {
        failure_message(reason, authenticated, alt_irk.is_some())
    };
    Ok(json!({
        "rediscovered": false,
        "reason": reason,
        "error": error,
        "services": services.len(),
        "candidates": candidates.len(),
        "authenticated_candidates": authenticated,
        "attempts": attempts,
    }))
}

fn pairing_sending_host(bytes: &[u8]) -> Option<String> {
    plist::from_bytes::<plist::Dictionary>(bytes)
        .ok()?
        .get("sending_host")
        .and_then(plist::Value::as_string)
        .map(str::to_owned)
}

fn load(path: &str) -> Result<Session> {
    Ok(Session {
        transport: Transport::Remote(serde_json::from_slice(&std::fs::read(path)?)?),
        control: None,
        connection: None,
        stream: Streaming::default(),
    })
}

async fn reply(session: &mut Session, line: &str) -> Value {
    let response = if line.len() > 2 * 1024 * 1024 {
        Err("Remote request exceeds size limit".into())
    } else {
        match serde_json::from_str::<Value>(line) {
            Ok(request) => Box::pin(session.request(request)).await,
            Err(e) => Err(e.into()),
        }
    };
    response.unwrap_or_else(|e| {
        let mut reply = json!({"isError":true,"transport_error":true,"error":e.to_string(),"screen_change_verified":false});
        if remote_connection_failed(e.as_ref()) {
            reply["reason"] = "remote_connection_failed".into();
        }
        reply
    })
}

/// How long the input media session stays open after the last input while nobody watches the
/// screen. An agent's next call comes after its model has thought, seconds later: within the hold it
/// reuses the session instead of reopening displayservice and waiting for its warmup. The open
/// session keeps the iPhone's camera and microphone busy for that long. Reads (an agent polling the
/// screen) neither extend it nor end it early; `release_input`, a disconnect, a reconnect and an app
/// installation end it at once.
pub(super) const INPUT_MEDIA_HOLD: Duration = Duration::from_secs(10);
/// How long the session stays open after the last viewer of the screen leaves.
const VIEWER_RELEASE: Duration = Duration::from_secs(1);

async fn sleep_until(deadline: Option<tokio::time::Instant>) {
    match deadline {
        Some(deadline) => tokio::time::sleep_until(deadline).await,
        None => std::future::pending::<()>().await,
    }
}

/// Runs `future` while the session idles: releases idle input media on time and, while someone
/// watches the screen, keeps its media session open. The deadlines are taken again whenever a
/// subscriber comes or goes, so the last one leaving starts the idle release.
async fn with_media_deadline<T>(
    session: &mut Session,
    future: impl std::future::Future<Output = T>,
) -> T {
    media_deadline(session, future, true).await
}

/// As `with_media_deadline`, for a request being taken or answered: idle input media is still
/// released on time, but the stream is not maintained meanwhile. A restart takes seconds, and one
/// begun after a request was accepted would hold that request behind it.
async fn while_serving<T>(
    session: &mut Session,
    future: impl std::future::Future<Output = T>,
) -> T {
    media_deadline(session, future, false).await
}

async fn media_deadline<T>(
    session: &mut Session,
    future: impl std::future::Future<Output = T>,
    maintain: bool,
) -> T {
    tokio::pin!(future);
    let mut subscribers = session.stream.hub.watch();
    loop {
        session.notice_viewers();
        if session
            .input_media_deadline()
            .is_some_and(|deadline| tokio::time::Instant::now() >= deadline)
        {
            let _ = session.release_input().await;
        }
        let deadline = session.input_media_deadline();
        let maintenance = if maintain {
            session.maintenance_due()
        } else {
            None
        };
        subscribers.borrow_and_update();
        tokio::select! {
            biased;
            output = &mut future => return output,
            () = sleep_until(deadline) => {
                let _ = session.release_input().await;
            }
            changed = subscribers.changed() => {
                if changed.is_err() {
                    return future.await;
                }
            }
            // Boxed: inline, the maintenance future overflowed a debug test thread's stack.
            () = sleep_until(maintenance) => Box::pin(session.maintain()).await,
        }
    }
}

pub async fn serve(path: &str) -> Result<Value> {
    use tokio::io::AsyncWriteExt;
    let mut session = load(path)?;
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut stdout = tokio::io::stdout();
    while let Some(line) = with_media_deadline(&mut session, lines.next_line()).await? {
        let output = reply(&mut session, &line).await;
        let mut bytes = serde_json::to_vec(&output)?;
        bytes.push(b'\n');
        while_serving(&mut session, async {
            stdout.write_all(&bytes).await?;
            stdout.flush().await
        })
        .await?;
    }
    session.stream.hub.close();
    let _ = session.close_media().await;
    Ok(json!({"closed":true}))
}

pub async fn serve_socket(path: &str, socket_path: &str) -> Result<Value> {
    let idle = idle_disconnect(std::env::var("POKI_DEVICE_IDLE_MINUTES").ok().as_deref());
    serve_session(load(path)?, socket_path, idle).await
}

pub async fn serve_local(udid: &str, socket_path: &str) -> Result<Value> {
    // EOF means the owning daemon is gone, including crashes without a shutdown hook.
    let owned_path = socket_path.to_owned();
    tokio::spawn(async move {
        use tokio::io::AsyncReadExt;
        let mut byte = [0u8; 1];
        let _ = tokio::io::stdin().read(&mut byte).await;
        let _ = std::fs::remove_file(owned_path);
        std::process::exit(0);
    });
    serve_session(
        Session {
            transport: Transport::Local(udid.into()),
            control: None,
            connection: None,
            stream: Streaming::default(),
        },
        socket_path,
        None,
    )
    .await
}

/// How long a wireless iPhone stays connected with nobody using it: POKI_DEVICE_IDLE_MINUTES, 10
/// when unset or invalid, None (never disconnect) for 0.
fn idle_disconnect(minutes: Option<&str>) -> Option<Duration> {
    let minutes = minutes
        .and_then(|value| value.trim().parse::<f64>().ok())
        .filter(|value| *value >= 0.0)
        .unwrap_or(10.0);
    if minutes == 0.0 {
        return None;
    }
    Duration::try_from_secs_f64(minutes * 60.0).ok()
}

/// Resolves once nobody has watched the screen for `idle`, counted from this call: the helper waits
/// here only between requests, so a request in progress is never idle time.
/// A phone that answers but refuses new pairing connections (it left Wi-Fi and is reached over
/// cellular) could not be connected again, so its tunnel is kept and it is asked again `idle` later.
async fn unused(hub: Arc<VideoHub>, idle: Duration, endpoint: Option<(String, u16)>) {
    let mut subscribers = hub.watch();
    loop {
        let watched = *subscribers.borrow_and_update() > 0;
        tokio::select! {
            biased;
            changed = subscribers.changed() => {
                if changed.is_err() {
                    return std::future::pending().await;
                }
            }
            () = tokio::time::sleep(idle), if !watched => {
                let refused = match &endpoint {
                    Some((host, port)) => dial(host, *port).await.is_err_and(|failure| failure.refused),
                    None => false,
                };
                if !refused {
                    return;
                }
            }
        }
    }
}

/// How long a helper that removed its socket still accepts a client that found it just before.
const LATE_CLIENT: Duration = Duration::from_millis(200);

/// `media_subscribe`: opens the screen video and hands this connection to a task that streams
/// frames on it (video.rs has the format), so the helper goes on serving other requests. The
/// connection stays the subscriber's until either side closes it. With `"status": true` the
/// subscriber also gets status records when the media session goes down and comes back.
async fn subscribe(
    session: &mut Session,
    mut stream: BufReader<tokio::net::UnixStream>,
    status: bool,
) {
    use tokio::io::AsyncWriteExt;
    let subscription = session.watch();
    let subscription = if status { subscription.with_status() } else { subscription };
    let opened = Box::pin(session.ensure_media()).await;
    let reply = match &opened {
        Ok(()) => {
            let size = session.stream.hub.size();
            // status: this helper sends status records to a subscriber that asked for them.
            json!({"subscribed":true,"codec":"hevc","width":size.map(|s| s.0),"height":size.map(|s| s.1),"status":status})
        }
        Err(error) => {
            let mut reply = json!({"isError":true,"subscribed":false,"error":error.to_string()});
            if error.is::<NoDisplayService>() {
                reply["reason"] = "display_service_missing".into();
            } else if remote_connection_failed(error.as_ref()) {
                reply["reason"] = "remote_connection_failed".into();
            }
            reply
        }
    };
    let mut bytes = serde_json::to_vec(&reply).unwrap_or_default();
    bytes.push(b'\n');
    let written = tokio::time::timeout(Duration::from_secs(5), stream.get_mut().write_all(&bytes))
        .await
        .is_ok_and(|r| r.is_ok());
    if opened.is_err() || !written {
        return;
    }
    tokio::spawn(async move {
        let mut socket = stream.into_inner();
        subscription.serve(&mut socket).await;
    });
}

/// Greets a client and reads its request line, within five seconds. The stream is not maintained
/// meanwhile (`while_serving`): the client sends its request only after the greeting, and a restart
/// begun in that moment would hold the accepted request behind a reopen.
async fn take_request(
    session: &mut Session,
    mut socket: tokio::net::UnixStream,
) -> Option<(BufReader<tokio::net::UnixStream>, String)> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    while_serving(session, async {
        let hello = format!("{}\n", json!({"pid":std::process::id()}));
        if socket.write_all(hello.as_bytes()).await.is_err() {
            return None;
        }
        let mut stream = BufReader::new(socket);
        let mut line = String::new();
        // The local directory is private. Bound incomplete requests so an abandoned client cannot hold the device.
        if !matches!(
            tokio::time::timeout(
                Duration::from_secs(5),
                (&mut stream).take(2 * 1024 * 1024 + 1).read_line(&mut line),
            )
            .await,
            Ok(Ok(n)) if n > 0
        ) {
            return None;
        }
        if line.len() > 2 * 1024 * 1024 {
            return None;
        }
        Some((stream, line))
    })
    .await
}

/// Serves the helper's socket until a `disconnect` request or, with `idle`, until the phone was not
/// used for that long. Either way the pairing stays, and the next call starts a new helper.
async fn serve_session(
    mut session: Session,
    socket_path: &str,
    idle: Option<Duration>,
) -> Result<Value> {
    use std::os::unix::fs::PermissionsExt;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::UnixListener::bind(socket_path)?;
    std::fs::set_permissions(socket_path, std::fs::Permissions::from_mode(0o600))?;
    println!("{}", json!({"ready":true}));
    std::io::stdout().flush()?;
    // Set once the phone went unused: the socket file is gone, so a new call starts another helper
    // (which may already listen at the same path), and only clients already connected are served.
    let mut leaving = false;
    loop {
        let limit = if leaving { Some(LATE_CLIENT) } else { idle };
        let endpoint = match &session.transport {
            Transport::Remote(config) if session.connection.is_some() && !leaving => {
                Some((config.host.clone(), config.port))
            }
            _ => None,
        };
        let hub = session.stream.hub.clone();
        let next = async {
            tokio::select! {
                biased;
                accepted = listener.accept() => Some(accepted),
                () = async {
                    match limit {
                        Some(limit) => unused(hub, limit, endpoint).await,
                        None => std::future::pending().await,
                    }
                } => None,
            }
        };
        let (socket, _) = match with_media_deadline(&mut session, next).await {
            Some(accepted) => accepted?,
            None if leaving => break,
            None => {
                let _ = std::fs::remove_file(socket_path);
                leaving = true;
                continue;
            }
        };
        let Some((mut stream, line)) = take_request(&mut session, socket).await else {
            continue;
        };
        if serde_json::from_str::<Value>(&line)
            .ok()
            .is_some_and(|v| v["op"] == "disconnect")
        {
            stream
                .get_mut()
                .write_all(b"{\"disconnected\":true}\n")
                .await?;
            break;
        }
        if let Some(subscription) = serde_json::from_str::<Value>(&line)
            .ok()
            .filter(|v| v["op"] == "media_subscribe")
        {
            subscribe(&mut session, stream, subscription["status"] == true).await;
            continue;
        }
        let request = serde_json::from_str::<Request>(&line);
        let screenshot_path = match &request {
            Ok(Request::Screenshot { path }) => Some(path),
            _ => None,
        };
        let read_only = request.as_ref().is_ok_and(Request::read_only);
        let mut byte = [0u8; 1];
        let (output, abandoned) = if read_only {
            // Draining an observation preserves service framing when its caller stops waiting.
            let response = reply(&mut session, &line);
            tokio::pin!(response);
            tokio::select! {
                biased;
                _ = stream.read(&mut byte) => (response.await, true),
                output = &mut response => (output, false),
            }
        } else {
            let result = tokio::select! {
                biased;
                _ = stream.read(&mut byte) => None,
                output = reply(&mut session, &line) => Some(output),
            };
            match result {
                Some(output) => (output, false),
                None => {
                    let _ = session.release_input().await;
                    continue;
                }
            }
        };
        if abandoned
            && session
                .input_media_deadline()
                .is_some_and(|deadline| tokio::time::Instant::now() >= deadline)
        {
            let _ = session.release_input().await;
        }
        let mut bytes = serde_json::to_vec(&output)?;
        bytes.push(b'\n');
        let delivered = !abandoned
            && matches!(
                while_serving(
                    &mut session,
                    tokio::time::timeout(
                        Duration::from_secs(5),
                        stream.get_mut().write_all(&bytes),
                    ),
                )
                .await,
                Ok(Ok(()))
            );
        if !delivered && output["saved"] == true {
            if let Some(path) = screenshot_path {
                let _ = tokio::fs::remove_file(path).await;
            }
        }
    }
    session.stream.hub.close();
    let _ = session.close_media().await;
    if !leaving {
        let _ = std::fs::remove_file(socket_path);
    }
    Ok(json!({"closed":true}))
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use idevice::{
        ReadWrite, RsdService as _,
        core_device::{AppServiceClient, DisplayServiceClient},
        rsd::RsdService,
        tcp::packets::{Ipv6Packet, ProtocolNumber, TcpFlags, TcpPacket},
    };
    use std::{
        cell::RefCell,
        collections::HashMap,
        net::{IpAddr, Ipv6Addr},
    };
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt, DuplexStream},
        sync::mpsc,
    };

    #[test]
    fn an_enter_passcode_refusal_asks_for_the_entry_and_never_to_keep_the_phone_unlocked() {
        let action = Request::EnterPasscode {
            passcode: "1234".into(),
        };
        let refusal = super::super::passcode::Refusal("the app in front is not the lock screen");
        let refused = unsent_reply(&action, super::super::not_sent_error(refusal)).unwrap();
        assert_eq!(refused["outcome"], "not_sent");
        assert_eq!(refused["sent"], false);
        assert_eq!(
            refused["error"],
            "Nothing was entered: the app in front is not the lock screen."
        );
        assert_eq!(
            refused["instruction"],
            "Nothing was typed. Bring up the lock screen's passcode entry and call enter_passcode again."
        );
        // A tunnel that could not open: still nothing typed, and still no "unlocked".
        let unreachable =
            unsent_reply(&action, super::super::not_sent_error("connection refused")).unwrap();
        let instruction = unreachable["instruction"].as_str().unwrap();
        assert!(instruction.contains("nothing was typed"), "{instruction}");
        assert!(!instruction.contains("unlocked"), "{instruction}");
        // Other input keeps its instruction.
        let tap = unsent_reply(
            &Request::Tap {
                x: 1,
                y: 1,
                duration_ms: 50,
            },
            super::super::not_sent_error("connection refused"),
        )
        .unwrap();
        assert_eq!(
            tap["instruction"],
            "Nothing reached the iPhone. Keep it connected and unlocked, then retry."
        );
    }

    #[test]
    fn a_launch_that_could_not_connect_keeps_the_not_sent_recovery_reason() {
        let action = Request::LaunchApp(super::super::apps::LaunchRequest {
            bundle_id: Some("com.example.App".into()),
            name: None,
            arguments: Vec::new(),
            environment: Default::default(),
            terminate_existing: false,
        });
        let connection: Box<dyn std::error::Error + Send + Sync> = Box::new(std::io::Error::new(
            std::io::ErrorKind::ConnectionRefused,
            "connection refused",
        ));
        let reply = unsent_reply(&action, Box::new(RemoteConnectionFailure(connection))).unwrap();
        assert_eq!(reply["outcome"], "not_sent");
        assert_eq!(reply["launched"], false);
        assert_eq!(reply["reason"], "remote_connection_failed");
    }

    fn resolved_service(
        port: u16,
        addresses: &[&str],
        identifier: &str,
        auth_tag: &str,
    ) -> mdns_sd::ResolvedService {
        let mut properties = HashMap::new();
        properties.insert("identifier".to_string(), identifier.to_string());
        properties.insert("authTag".to_string(), auth_tag.to_string());
        mdns_sd::ServiceInfo::new(
            REMOTE_PAIRING_SERVICE_TYPE,
            "fixture",
            "fixture.local.",
            addresses,
            port,
            properties,
        )
        .unwrap()
        .as_resolved_service()
    }

    #[test]
    fn rediscovery_prefers_the_cryptographically_matching_advertisement_and_dedupes_endpoints() {
        // Fixed vector from idevice's remote pairing tests.
        let alt_irk = [
            50, 10, 122, 100, 99, 243, 92, 205, 164, 187, 214, 235, 227, 171, 236, 139,
        ];
        let identifier = "2BE6E510-0325-4365-923E-B14C6F57DB3A";
        let good = resolved_service(60293, &["192.0.2.10"], identifier, "kXjlTr2l");
        let mut duplicate = good.clone();
        duplicate.txt_properties =
            resolved_service(60293, &["192.0.2.10"], identifier, "AAAAAAA").txt_properties;
        let wrong = resolved_service(49152, &["192.0.2.11"], identifier, "AAAAAAA");
        let candidates = discovery_candidates(&[wrong, duplicate, good], Some(&alt_irk), "192.0.2.11");
        assert_eq!(candidates.len(), 2, "the same host and port is tried once");
        assert_eq!(candidates[0].host, "192.0.2.10");
        assert_eq!(candidates[0].port, 60293);
        assert!(candidates[0].authenticated);
        assert_eq!(candidates[1].host, "192.0.2.11");
        assert!(!candidates[1].authenticated);
    }

    #[test]
    fn rediscovery_without_an_altirk_still_leaves_pair_verify_as_the_identity_check() {
        let service = resolved_service(60293, &["192.0.2.10"], "any-identifier", "kXjlTr2l");
        let candidates = discovery_candidates(&[service], None, "192.0.2.10");
        assert_eq!(candidates.len(), 1);
        assert!(!candidates[0].authenticated);
    }

    #[test]
    fn rediscovery_diagnosis_prioritizes_a_reached_but_unready_device_service() {
        let attempts = vec![
            json!({"stage":"endpoint_unreachable"}),
            json!({"stage":"pairing_verification_failed"}),
            json!({"stage":"service_not_ready"}),
        ];
        assert_eq!(failure_reason(&attempts), "service_not_ready");
        assert_eq!(failure_reason(&attempts[..2]), "pairing_verification_failed");
        assert_eq!(failure_reason(&attempts[..1]), "endpoint_unreachable");
    }

    #[test]
    fn rediscovery_cache_rewrite_preserves_pairing_identity_and_unrelated_fields() {
        use std::os::unix::fs::PermissionsExt;
        let directory = std::env::temp_dir().join(format!("poki-rediscovery-test-{}", std::process::id()));
        std::fs::create_dir_all(&directory).unwrap();
        let path = directory.join("config.json");
        std::fs::write(
            &path,
            r#"{"id":"phone","host":"192.0.2.10","port":49152,"pairing_file":"/pairing.plist","unrelated":true}"#,
        )
        .unwrap();
        write_config_cache(path.to_str().unwrap(), "192.0.2.10", 60293).unwrap();
        let rewritten: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(rewritten["id"], "phone");
        assert_eq!(rewritten["pairing_file"], "/pairing.plist");
        assert_eq!(rewritten["unrelated"], true);
        assert_eq!(rewritten["host"], "192.0.2.10");
        assert_eq!(rewritten["port"], 60293);
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        let _ = std::fs::remove_dir_all(directory);
    }

    thread_local! {
        // Receives the phone end of every tunnel the session builds.
        static PHONE: RefCell<Option<mpsc::UnboundedSender<DuplexStream>>> = const { RefCell::new(None) };
        // While set, media sessions open here instead of on a phone (`open_media`).
        static MEDIA: RefCell<Option<MediaPhone>> = const { RefCell::new(None) };
    }

    /// A phone whose media sessions take `open` to start and then deliver nothing, as a still
    /// screen whose phone ignores keyframe requests. `opened` counts them.
    #[derive(Default)]
    struct MediaPhone {
        open: Duration,
        opened: usize,
        /// Keeps each session's video feed open, so it stays alive until it is closed.
        feeds: Vec<mpsc::UnboundedSender<crate::video::Datagram>>,
    }

    fn media_phone(open: Duration) {
        MEDIA.with(|slot| {
            *slot.borrow_mut() = Some(MediaPhone {
                open,
                ..Default::default()
            })
        });
    }

    fn media_opened() -> usize {
        MEDIA.with(|slot| slot.borrow().as_ref().map_or(0, |phone| phone.opened))
    }

    /// `InputMedia::connect` in tests: a media session from the `MEDIA` phone, with the same one-second
    /// warmup a phone's has. None when no test set one up.
    pub(crate) async fn open_media(hub: &Arc<VideoHub>) -> Option<Result<InputMedia>> {
        let open = MEDIA.with(|slot| slot.borrow().as_ref().map(|phone| phone.open))?;
        tokio::time::sleep(open).await;
        let now = tokio::time::Instant::now();
        let (mut media, _closed, video, _rtcp) = watched_media(hub, now).await;
        media.ready_at = now + Duration::from_millis(1000);
        media.release_at = media.ready_at;
        MEDIA.with(|slot| {
            let mut slot = slot.borrow_mut();
            let phone = slot.as_mut().unwrap();
            phone.opened += 1;
            phone.feeds.push(video);
        });
        Some(Ok(media))
    }

    fn tunnel() -> (Connection, DuplexStream) {
        let (host, phone) = tokio::io::duplex(1 << 16);
        let adapter = idevice::tcp::adapter::Adapter::new(
            Box::new(host),
            "fd00::1".parse().unwrap(),
            "fd00::2".parse().unwrap(),
        )
        .to_async_handle();
        let services = [
            DisplayServiceClient::<Box<dyn ReadWrite>>::rsd_service_name().to_string(),
            AppServiceClient::<Box<dyn ReadWrite>>::rsd_service_name().to_string(),
            "com.apple.accessibility.axAuditDaemon.remoteAXService".to_string(),
            crate::Hid::rsd_service_name().to_string(),
            "com.apple.coredevice.deviceinfo".to_string(),
        ]
        .into_iter()
        .zip(50000u16..)
        .map(|(name, port)| {
            let service = RsdService {
                entitlement: String::new(),
                port,
                uses_remote_xpc: true,
                features: None,
                service_version: None,
            };
            (name, service)
        })
        .collect();
        let rsd = RsdHandshake {
            services,
            protocol_version: 2,
            properties: HashMap::new(),
            uuid: String::new(),
        };
        let connection = Connection {
            adapter,
            rsd,
            rsd_port: 58783,
            provider: None,
            media: None,
        };
        (connection, phone)
    }

    pub(super) async fn connect_local(_udid: &str) -> Result<Connection> {
        let (connection, phone) = tunnel();
        PHONE.with(|sender| sender.borrow().as_ref().map(|sender| sender.send(phone)));
        Ok(connection)
    }

    // A cable pulled while the helper idles: the tunnel's stream ends and its adapter task exits.
    async fn unplugged() -> Connection {
        let (connection, phone) = tunnel();
        drop(phone);
        while connection.adapter.bind_udp(0).await.is_ok() {}
        connection
    }

    // A phone that answers: it accepts connections to `open` ports, resets the others and acknowledges
    // every segment. It hangs up once a connection has carried `hang_up_on`, and reports whether it did.
    async fn answer(mut wire: DuplexStream, open: Vec<u16>, hang_up_on: Option<&[u8]>) -> bool {
        let host: Ipv6Addr = "fd00::1".parse().unwrap();
        let phone: Ipv6Addr = "fd00::2".parse().unwrap();
        let mut carried: HashMap<u16, Vec<u8>> = HashMap::new();
        loop {
            let mut header = [0u8; 40];
            if wire.read_exact(&mut header).await.is_err() {
                return false;
            }
            let mut packet = vec![0u8; u16::from_be_bytes([header[4], header[5]]) as usize];
            if wire.read_exact(&mut packet).await.is_err() {
                return false;
            }
            if header[6] != ProtocolNumber::Tcp as u8 {
                continue;
            }
            let segment = TcpPacket::parse(&packet).unwrap();
            let (seq, flags) = match segment.flags {
                TcpFlags { syn: true, .. } if open.contains(&segment.destination_port) => (
                    0,
                    TcpFlags {
                        syn: true,
                        ack: true,
                        ..Default::default()
                    },
                ),
                TcpFlags { syn: true, .. } => (
                    0,
                    TcpFlags {
                        rst: true,
                        ack: true,
                        ..Default::default()
                    },
                ),
                _ if segment.payload.is_empty() => continue,
                _ => (
                    1,
                    TcpFlags {
                        ack: true,
                        ..Default::default()
                    },
                ),
            };
            let ack = segment
                .sequence_number
                .wrapping_add(segment.payload.len().max(segment.flags.syn as usize) as u32);
            let reply = TcpPacket::create(
                IpAddr::V6(phone),
                IpAddr::V6(host),
                segment.destination_port,
                segment.source_port,
                seq,
                ack,
                flags,
                u16::MAX,
                &[],
                &[],
            );
            let reply = Ipv6Packet::create(phone, host, ProtocolNumber::Tcp, 64, &reply);
            if wire.write_all(&reply).await.is_err() {
                return false;
            }
            let carried = carried.entry(segment.source_port).or_default();
            carried.extend(&segment.payload);
            if hang_up_on.is_some_and(|marker| carried.windows(marker.len()).any(|w| w == marker)) {
                return true;
            }
        }
    }

    #[tokio::test]
    async fn data_socket_uses_control_peer_address_and_listener_port() {
        use tokio::net::TcpListener;
        let control_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = TcpStream::connect(control_listener.local_addr().unwrap())
            .await
            .unwrap();
        let (_phone, _) = control_listener.accept().await.unwrap();
        let data_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let control = Control {
            client: RemotePairingClient::new(RpPairingSocket::new(client), "poki-mcp"),
            peer: control_listener.local_addr().unwrap(),
        };
        let mut socket = control
            .open_data_socket(data_listener.local_addr().unwrap().port())
            .await
            .unwrap();
        let (mut data, _) = data_listener.accept().await.unwrap();
        socket.write_all(b"data").await.unwrap();
        let mut bytes = [0; 4];
        data.read_exact(&mut bytes).await.unwrap();
        assert_eq!(&bytes, b"data");
        assert_eq!(
            socket.peer_addr().unwrap(),
            data_listener.local_addr().unwrap()
        );
    }

    #[test]
    fn only_bonjour_hosts_opt_into_control_refresh() {
        for (host, expected) in [
            ("phone.local", true),
            ("Phone.LOCAL.", true),
            ("phone.tailnet.ts.net", false),
            ("localhost", false),
            ("127.0.0.1", false),
            ("fe80::1%en0", false),
            ("fe80::1%en0.local", false),
        ] {
            let config = Config {
                id: "fixture".into(),
                host: host.into(),
                port: 1,
                pairing_file: "missing".into(),
            };
            assert_eq!(config.uses_bonjour(), expected, "{host}");
        }
    }

    #[tokio::test]
    async fn bonjour_explicit_reconnect_refreshes_control_and_preserves_live_tunnel() {
        use tokio::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let (mut phone, _) = listener.accept().await.unwrap();
        let (live, _wire) = tunnel();
        let mut session = Session {
            transport: Transport::Remote(Config {
                id: "fixture".into(),
                host: "poki-test-missing.local".into(),
                port: 1,
                pairing_file: "/not-real".into(),
            }),
            control: Some(Control {
                client: RemotePairingClient::new(RpPairingSocket::new(client), "poki-mcp"),
                peer: listener.local_addr().unwrap(),
            }),
            connection: Some(live),
            stream: Streaming::default(),
        };
        let received = tokio::spawn(async move { phone.read(&mut [0u8; 4096]).await.unwrap_or(0) });
        assert!(session.request(json!({"op":"reconnect"})).await.is_err());
        assert_eq!(
            received.await.unwrap(),
            0,
            "explicit Bonjour reconnect reused stale control"
        );
        assert!(
            session
                .connection
                .as_ref()
                .expect("working tunnel discarded")
                .adapter
                .bind_udp(0)
                .await
                .is_ok()
        );
    }

    #[tokio::test]
    async fn dead_bonjour_tunnel_drops_stale_control() {
        use tokio::net::TcpListener;
        // The old control socket still looks alive, while the underlying tunnel died.
        let old = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = TcpStream::connect(old.local_addr().unwrap()).await.unwrap();
        let (mut old_phone, _) = old.accept().await.unwrap();
        let stale = RemotePairingClient::new(RpPairingSocket::new(client), "poki-mcp");
        let mut session = Session {
            transport: Transport::Remote(Config {
                id: "synthetic-phone".into(),
                host: "poki-test-missing.local".into(),
                port: 1,
                pairing_file: "/not-a-real-pairing-file".into(),
            }),
            control: Some(Control {
                client: stale,
                peer: old.local_addr().unwrap(),
            }),
            connection: Some(unplugged().await),
            stream: Streaming::default(),
        };
        let received =
            tokio::spawn(async move { old_phone.read(&mut [0u8; 4096]).await.unwrap_or(0) });
        assert!(session.request(json!({"op":"ax_tree"})).await.is_err());
        assert_eq!(
            received.await.unwrap(),
            0,
            "dead Bonjour tunnel reused its stale control"
        );
    }

    #[tokio::test]
    async fn non_bonjour_recovery_keeps_using_its_existing_control() {
        use tokio::net::TcpListener;
        // A nonexistent interface makes an accidental scoped-IP redial fail
        // locally, without probing any real LAN endpoint in this regression.
        for host in [
            "127.0.0.1",
            "fd00::1",
            "fe80::1%poki-no-such-interface",
            "phone.tailnet.ts.net",
            "localhost",
        ] {
            let old = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let client = TcpStream::connect(old.local_addr().unwrap()).await.unwrap();
            let (mut phone, _) = old.accept().await.unwrap();
            let current = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let mut session = Session {
                transport: Transport::Remote(Config {
                    id: "synthetic-phone".into(),
                    host: host.into(),
                    port: current.local_addr().unwrap().port(),
                    pairing_file: "/not-a-real-pairing-file".into(),
                }),
                control: Some(Control {
                    client: RemotePairingClient::new(RpPairingSocket::new(client), "poki-mcp"),
                    peer: old.local_addr().unwrap(),
                }),
                connection: Some(unplugged().await),
                stream: Streaming::default(),
            };
            let received =
                tokio::spawn(async move { phone.read(&mut [0u8; 4096]).await.unwrap_or(0) });
            assert!(session.request(json!({"op":"ax_tree"})).await.is_err());
            assert!(
                received.await.unwrap() > 0,
                "fixed-IP recovery dropped its established control"
            );
        }
    }

    #[tokio::test]
    async fn unreachable_control_reports_each_address_and_its_os_error() {
        use tokio::net::TcpListener;
        // macOS gives its loopback interface the link-local fe80::1; Linux does not, and numbers
        // the refused-connection error differently.
        let mut cases = vec![("127.0.0.1", "127.0.0.1")];
        if cfg!(target_os = "macos") {
            cases.push(("fe80::1%lo0", "[fe80::1%lo0]"));
        }
        for (host, address) in cases {
            let listener = TcpListener::bind((host, 0)).await.unwrap();
            let port = listener.local_addr().unwrap().port();
            drop(listener);
            let mut session = Session {
                transport: Transport::Remote(Config {
                    id: "synthetic-phone".into(),
                    host: host.into(),
                    port,
                    pairing_file: "/not-a-real-pairing-file".into(),
                }),
                control: None,
                connection: None,
                stream: Streaming::default(),
            };
            let error = session
                .request(json!({"op":"connect"}))
                .await
                .unwrap_err()
                .to_string();
            assert!(
                error.starts_with("Remote pairing is unreachable"),
                "{error}"
            );
            assert!(
                error.contains(&format!(
                    "{address}:{port}: Connection refused (os error {})",
                    libc::ECONNREFUSED
                )),
                "{error}"
            );
        }
    }

    #[tokio::test]
    async fn failed_remote_replacement_keeps_the_working_tunnel() {
        use tokio::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let (mut live, _phone) = tunnel();
        live.rsd.uuid = "working tunnel".into();
        let mut session = Session {
            transport: Transport::Remote(Config {
                id: "synthetic-phone".into(),
                host: "localhost".into(),
                port,
                pairing_file: "/not-a-real-pairing-file".into(),
            }),
            control: None,
            connection: Some(live),
            stream: Streaming::default(),
        };
        assert!(session.request(json!({"op":"reconnect"})).await.is_err());
        let kept = session
            .connection
            .as_ref()
            .expect("working tunnel was discarded");
        assert_eq!(kept.rsd.uuid, "working tunnel");
        assert!(kept.adapter.bind_udp(0).await.is_ok());
    }

    #[tokio::test]
    async fn first_request_after_replug_rebuilds_the_tunnel_and_never_claims_delivery() {
        let mut failures = Vec::new();
        for request in [
            json!({"op":"tap","x":100,"y":200}),
            json!({"op":"launch_app","bundle_id":"local.fixture"}),
            json!({"op":"ax_tree"}),
        ] {
            let (sender, mut phones) = mpsc::unbounded_channel();
            PHONE.with(|slot| *slot.borrow_mut() = Some(sender));
            // The rebuilt tunnel carries the request's first packet; then the phone is gone again.
            let reached = tokio::spawn(async move {
                let mut reached = false;
                while let Some(mut phone) = phones.recv().await {
                    let mut byte = [0u8; 1];
                    reached |= phone.read(&mut byte).await.is_ok_and(|n| n > 0);
                }
                reached
            });
            let mut session = Session {
                transport: Transport::Local("fixture-phone".into()),
                control: None,
                connection: Some(unplugged().await),
                stream: Streaming::default(),
            };
            let reply = session.request(request.clone()).await;
            PHONE.with(|slot| slot.borrow_mut().take());
            if !reached.await.unwrap() {
                failures.push(format!(
                    "{request}: did not rebuild the tunnel; reply: {reply:?}"
                ));
            }
            let reported = match (request["op"].as_str().unwrap(), &reply) {
                ("ax_tree", Err(error)) => !error.to_string().contains("delivered"),
                ("tap", Ok(reply)) => {
                    reply["outcome"] == "not_sent" && reply["stop_reason"] == "error"
                }
                ("launch_app", Ok(reply)) => reply["outcome"] == "not_sent",
                _ => false,
            };
            if !reported {
                failures.push(format!(
                    "{request}: nothing was sent, but the reply is {reply:?}"
                ));
            }
        }
        assert!(failures.is_empty(), "{}", failures.join("\n"));
    }

    #[tokio::test]
    async fn a_request_refused_before_any_input_says_nothing_was_sent() {
        let mut failures = Vec::new();
        let stroke = |time_ms: Value| json!({"op":"draw_strokes","strokes":[[{"x":100,"y":100,"time_ms":0},{"x":200,"y":200,"time_ms":time_ms}]]});
        for request in [
            // Refused by validation, and refused while parsing.
            stroke(json!(0)),
            stroke(json!("12")),
            json!({"op":"tap","x":-1,"y":200}),
            json!({"op":"ax_tree","include_offscreen":"yes"}),
        ] {
            // No tunnel is open, so a refusal must come before any connection attempt.
            let mut session = Session {
                transport: Transport::Local("fixture-phone".into()),
                control: None,
                connection: None,
                stream: Streaming::default(),
            };
            let reply = session.request(request.clone()).await;
            let reported = match (request["op"].as_str().unwrap(), &reply) {
                ("ax_tree", Err(error)) => !error.to_string().contains("delivered"),
                (_, Ok(reply)) => {
                    reply["outcome"] == "not_sent"
                        && reply["sent"] == false
                        && reply["isError"] == true
                        && !reply["instruction"]
                            .as_str()
                            .unwrap_or("")
                            .contains("delivered")
                }
                _ => false,
            };
            if !reported || session.connection.is_some() {
                failures.push(format!(
                    "{request}: nothing was sent, but the reply is {reply:?}"
                ));
            }
        }
        assert!(failures.is_empty(), "{}", failures.join("\n"));
    }

    #[tokio::test(start_paused = true)]
    async fn a_tunnel_whose_phone_stops_answering_is_rebuilt() {
        let mut failures = Vec::new();
        for request in [json!({"op":"ax_tree"}), json!({"op":"tap","x":100,"y":200})] {
            let (sender, mut phones) = mpsc::unbounded_channel();
            PHONE.with(|slot| *slot.borrow_mut() = Some(sender));
            // The adapter task keeps running, but the phone never answers: Wi-Fi dropped without a reset.
            let (mut silent, _phone) = tunnel();
            silent.rsd.uuid = "silent tunnel".into();
            let mut session = Session {
                transport: Transport::Local("fixture-phone".into()),
                control: None,
                connection: Some(silent),
                stream: Streaming::default(),
            };
            let reply = session.request(request.clone()).await;
            PHONE.with(|slot| slot.borrow_mut().take());
            if phones.recv().await.is_none() {
                failures.push(format!(
                    "{request}: a silent tunnel was kept; reply: {reply:?}"
                ));
            }
            if session.connection.as_ref().map(|c| c.rsd.uuid.as_str()) == Some("silent tunnel") {
                failures.push(format!("{request}: the silent tunnel is still in use"));
            }
            let reported = match (request["op"].as_str().unwrap(), &reply) {
                ("ax_tree", Err(error)) => !error.to_string().contains("delivered"),
                ("tap", Ok(reply)) => {
                    reply["outcome"] == "not_sent" && reply["stop_reason"] == "error"
                }
                _ => false,
            };
            if !reported {
                failures.push(format!(
                    "{request}: nothing was sent, but the reply is {reply:?}"
                ));
            }
        }
        assert!(failures.is_empty(), "{}", failures.join("\n"));
    }

    fn session_with(connection: Connection) -> Session {
        Session {
            transport: Transport::Local("fixture-phone".into()),
            control: None,
            connection: Some(connection),
            stream: Streaming::default(),
        }
    }

    #[tokio::test]
    async fn ddi_status_reports_displayservice_without_opening_a_phone_service() {
        let (connection, _phone) = tunnel();
        let mut session = session_with(connection);
        for request in [
            json!({"op":"ddi_status"}),
            json!({"op":"ddi_status","services_only":true}),
        ] {
            let reply = session.request(request).await.unwrap();
            assert_eq!(reply["display_service"], true, "{reply}");
            assert_eq!(reply["cryptexd"], false, "{reply}");
            assert_eq!(reply["ddi"], Value::Null, "{reply}");
        }
        // With cryptexd listed, services_only still answers from the service list: this fake phone
        // never answers a cryptexd request, so asking it would hang.
        let cryptexd = session.connection.as_ref().unwrap().rsd.services
            [crate::Hid::rsd_service_name().as_ref()]
        .clone();
        session
            .connection
            .as_mut()
            .unwrap()
            .rsd
            .services
            .insert("com.apple.security.cryptexd.remote".into(), cryptexd);
        let reply = tokio::time::timeout(
            Duration::from_secs(5),
            session.request(json!({"op":"ddi_status","services_only":true})),
        )
        .await
        .expect("services_only must not ask the phone")
        .unwrap();
        assert_eq!(reply["cryptexd"], true, "{reply}");
        assert_eq!(reply["ddi_error"], Value::Null, "{reply}");
    }

    #[tokio::test(start_paused = true)]
    async fn ddi_status_leaves_an_open_input_session_alone() {
        let (display, _display_phone) = tokio::io::duplex(1 << 16);
        let now = tokio::time::Instant::now();
        let media = InputMedia {
            client: DisplayServiceClient::from_stream(Box::new(display))
                .await
                .unwrap(),
            receivers: tokio::task::JoinSet::new(),
            ready_at: now,
            release_at: now + INPUT_MEDIA_HOLD,
            display_id: 1,
            hub: Default::default(),
            alive: Arc::new(std::sync::atomic::AtomicBool::new(true)),
        };
        let (mut connection, _phone) = tunnel();
        connection.media = Some(media);
        let mut session = session_with(connection);
        let reply = session
            .request(json!({"op":"ddi_status","services_only":true}))
            .await
            .unwrap();
        assert_eq!(reply["display_service"], true, "{reply}");
        assert!(
            session.connection.as_ref().unwrap().media.is_some(),
            "a status read tore down the input session"
        );
    }

    #[tokio::test]
    async fn install_ddi_names_the_stage_that_failed_before_touching_the_phone() {
        let (mut connection, _phone) = tunnel();
        connection
            .rsd
            .services
            .remove(DisplayServiceClient::<Box<dyn ReadWrite>>::rsd_service_name().as_ref());
        let mut session = session_with(connection);
        assert!(
            session.request(json!({"op":"install_ddi"})).await.is_err(),
            "install_ddi without restore_dir must be refused"
        );
        let reply = session
            .request(json!({"op":"install_ddi","restore_dir":"/nonexistent"}))
            .await
            .unwrap();
        assert_eq!(reply["installed"], false, "{reply}");
        assert_eq!(reply["stage"], "unavailable", "{reply}");
        assert_eq!(reply["display_service"], false, "{reply}");

        let cryptexd = session.connection.as_ref().unwrap().rsd.services
            [crate::Hid::rsd_service_name().as_ref()]
        .clone();
        session
            .connection
            .as_mut()
            .unwrap()
            .rsd
            .services
            .insert("com.apple.security.cryptexd.remote".into(), cryptexd);
        let missing = std::env::temp_dir().join(format!("poki-no-ddi-{}", uuid::Uuid::new_v4()));
        let reply = session
            .request(json!({"op":"install_ddi","restore_dir":missing.to_str().unwrap()}))
            .await
            .unwrap();
        assert_eq!(reply["installed"], false, "{reply}");
        assert_eq!(reply["stage"], "image", "{reply}");
    }

    #[tokio::test]
    async fn a_service_refused_on_a_live_tunnel_keeps_that_tunnel() {
        let (sender, mut phones) = mpsc::unbounded_channel();
        PHONE.with(|slot| *slot.borrow_mut() = Some(sender));
        // The adapter is alive, but the phone offers no display service, so opening it fails before any input.
        let (mut live, _phone) = tunnel();
        live.rsd.services.clear();
        live.rsd.uuid = "live tunnel".into();
        let mut session = Session {
            transport: Transport::Local("fixture-phone".into()),
            control: None,
            connection: Some(live),
            stream: Streaming::default(),
        };
        let reply = session.request(json!({"op":"tap","x":100,"y":200})).await;
        PHONE.with(|slot| slot.borrow_mut().take());
        let reply = reply.expect("a refused service is a reply, not a transport error");
        assert_eq!(reply["outcome"], "not_sent", "{reply}");
        assert_eq!(reply["stop_reason"], "error", "{reply}");
        assert_eq!(reply["reason"], "display_service_missing", "{reply}");
        assert!(phones.recv().await.is_none(), "a live tunnel was rebuilt");
        let kept = session
            .connection
            .as_ref()
            .expect("the live tunnel was dropped");
        assert_eq!(kept.rsd.uuid, "live tunnel");
        assert!(kept.adapter.bind_udp(0).await.is_ok());
    }

    #[tokio::test(start_paused = true)]
    async fn a_tap_cut_off_after_it_reached_the_phone_is_not_repeated() {
        let (sender, mut phones) = mpsc::unbounded_channel();
        PHONE.with(|slot| *slot.borrow_mut() = Some(sender));
        // An earlier input left the media session open, so the tap goes straight to the touch service.
        let (display, _display_phone) = tokio::io::duplex(1 << 16);
        let now = tokio::time::Instant::now();
        let media = InputMedia {
            client: DisplayServiceClient::from_stream(Box::new(display))
                .await
                .unwrap(),
            receivers: tokio::task::JoinSet::new(),
            ready_at: now,
            release_at: now + INPUT_MEDIA_HOLD,
            display_id: 1,
            hub: Default::default(),
            alive: Arc::new(std::sync::atomic::AtomicBool::new(true)),
        };
        let (mut connection, phone) = tunnel();
        // This phone advertises device information and refuses the display query, so the tap also
        // shows that such a phone keeps the main touchscreen.
        connection.media = Some(media);
        let touch = connection.rsd.services[crate::Hid::rsd_service_name().as_ref()].port;
        // The touch report reaches the phone; the tunnel goes down before the release.
        let phone = tokio::spawn(async move { answer(phone, vec![touch], Some(b"send\0")).await });
        let mut session = Session {
            transport: Transport::Local("fixture-phone".into()),
            control: None,
            connection: Some(connection),
            stream: Streaming::default(),
        };
        let reply = session.request(json!({"op":"tap","x":100,"y":200})).await;
        PHONE.with(|slot| slot.borrow_mut().take());
        assert!(
            phone.await.unwrap(),
            "the touch never reached the phone; reply: {reply:?}"
        );
        let error = reply.expect_err("a tap that may have landed was reported as a reply");
        assert!(
            error.to_string().contains("Input may have been delivered"),
            "{error}"
        );
        assert!(
            phones.recv().await.is_none(),
            "the tap was repeated on a new tunnel"
        );
        assert!(session.connection.is_none(), "the dead tunnel was kept");
    }

    #[tokio::test(start_paused = true)]
    async fn a_socket_error_on_a_tunnel_whose_phone_still_answers_keeps_that_tunnel() {
        let (sender, mut phones) = mpsc::unbounded_channel();
        PHONE.with(|slot| *slot.borrow_mut() = Some(sender));
        // The phone resets the display service connection but still accepts its RSD port.
        let (mut live, phone) = tunnel();
        live.rsd.uuid = "live tunnel".into();
        tokio::spawn(answer(phone, vec![live.rsd_port], None));
        let mut session = Session {
            transport: Transport::Local("fixture-phone".into()),
            control: None,
            connection: Some(live),
            stream: Streaming::default(),
        };
        let reply = session.request(json!({"op":"tap","x":100,"y":200})).await;
        PHONE.with(|slot| slot.borrow_mut().take());
        let reply = reply.expect("a reset service is a reply, not a transport error");
        assert_eq!(reply["outcome"], "not_sent", "{reply}");
        assert_eq!(reply["stop_reason"], "error", "{reply}");
        assert!(
            phones.recv().await.is_none(),
            "a tunnel whose phone answers was rebuilt"
        );
        let kept = session
            .connection
            .as_ref()
            .expect("the live tunnel was dropped");
        assert_eq!(kept.rsd.uuid, "live tunnel");
    }

    #[tokio::test(start_paused = true)]
    async fn idle_session_releases_input_media_and_keeps_the_tunnel() {
        use tokio::io::AsyncBufReadExt;
        let (sender, mut phones) = mpsc::unbounded_channel();
        PHONE.with(|slot| *slot.borrow_mut() = Some(sender));
        let make_media = |now: tokio::time::Instant| async move {
            let (display, display_phone) = tokio::io::duplex(1 << 16);
            let (media_open, media_closed) = mpsc::unbounded_channel::<()>();
            let mut receivers = tokio::task::JoinSet::new();
            receivers.spawn(async move {
                let _open = media_open;
                std::future::pending::<()>().await;
            });
            let media = InputMedia {
                client: DisplayServiceClient::from_stream(Box::new(display))
                    .await
                    .unwrap(),
                receivers,
                ready_at: now,
                release_at: now + INPUT_MEDIA_HOLD,
                display_id: 1,
                hub: Default::default(),
                alive: Arc::new(std::sync::atomic::AtomicBool::new(true)),
            };
            drop(display_phone);
            (media, media_closed)
        };

        // 1. In-flight read-only operation crossing the hold after the last input releases media
        // while keeping the live tunnel intact. Reads before it did not extend the hold.
        let start = tokio::time::Instant::now();
        let (media, mut slow_read_closed) = make_media(start).await;
        let (mut connection, phone) = tunnel();
        connection.rsd.uuid = "live tunnel".into();
        connection.media = Some(media);
        let rsd_port = connection.rsd_port;
        let ax_port =
            connection.rsd.services["com.apple.accessibility.axAuditDaemon.remoteAXService"].port;
        tokio::spawn(answer(phone, vec![rsd_port, ax_port], None));
        let mut session = Session {
            transport: Transport::Local("fixture-phone".into()),
            control: None,
            connection: Some(connection),
            stream: Streaming::default(),
        };
        tokio::time::advance(INPUT_MEDIA_HOLD - Duration::from_secs(1)).await;
        assert_eq!(
            session.input_media_deadline(),
            Some(start + INPUT_MEDIA_HOLD)
        );
        let closed_at = tokio::spawn(async move {
            assert!(slow_read_closed.recv().await.is_none());
            start.elapsed()
        });
        assert!(session.request(json!({"op":"ax_tree"})).await.is_err());
        assert_eq!(closed_at.await.unwrap(), INPUT_MEDIA_HOLD);
        assert!(start.elapsed() > INPUT_MEDIA_HOLD);
        assert!(session.connection.as_ref().unwrap().media.is_none());
        assert!(
            session
                .connection
                .as_ref()
                .unwrap()
                .adapter
                .bind_udp(0)
                .await
                .is_ok()
        );

        // 2. Refused requests and half-open sockets just before the idle deadline cannot delay release.
        let reset_now = tokio::time::Instant::now();
        let (media, _media_closed) = make_media(reset_now).await;
        session.connection.as_mut().unwrap().media = Some(media);
        let refused = session
            .request(json!({"op":"tap","x":-1,"y":200}))
            .await
            .unwrap();
        assert_eq!(refused["outcome"], "not_sent");
        assert_eq!(
            session.input_media_deadline(),
            Some(reset_now + INPUT_MEDIA_HOLD)
        );
        // Reconnect releases open input media immediately while preserving the working tunnel if replacement fails.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let dead_port = listener.local_addr().unwrap().port();
        drop(listener);
        let (mut remote_live, _remote_phone) = tunnel();
        let (remote_media, mut remote_media_closed) = make_media(reset_now).await;
        remote_live.media = Some(remote_media);
        let mut remote_session = Session {
            transport: Transport::Remote(Config {
                id: "synthetic-phone".into(),
                host: "127.0.0.1".into(),
                port: dead_port,
                pairing_file: "/not-a-real-pairing-file".into(),
            }),
            control: None,
            connection: Some(remote_live),
            stream: Streaming::default(),
        };
        assert!(
            remote_session
                .request(json!({"op":"reconnect"}))
                .await
                .is_err()
        );
        assert!(remote_media_closed.recv().await.is_none());
        assert!(remote_session.connection.as_ref().unwrap().media.is_none());
        assert!(
            remote_session
                .connection
                .as_ref()
                .unwrap()
                .adapter
                .bind_udp(0)
                .await
                .is_ok()
        );

        let reset_now = tokio::time::Instant::now();
        let (media, mut media_closed) = make_media(reset_now).await;
        session.connection.as_mut().unwrap().media = Some(media);

        let dir = socket_dir("idle-media");
        let socket_path = dir.join("session.sock");
        let socket_str = socket_path.to_str().unwrap().to_owned();
        let client_socket = socket_path.clone();
        let client = async move {
            while !client_socket.exists() {
                tokio::task::yield_now().await;
            }
            tokio::time::sleep(INPUT_MEDIA_HOLD - Duration::from_millis(100)).await;
            let stalled = tokio::net::UnixStream::connect(&client_socket)
                .await
                .unwrap();
            let mut stalled_reader = BufReader::new(stalled);
            let mut greeting = String::new();
            stalled_reader.read_line(&mut greeting).await.unwrap();

            assert!(
                media_closed.recv().await.is_none(),
                "idle input media session was not closed during stalled client read"
            );
            assert!(
                reset_now.elapsed() >= INPUT_MEDIA_HOLD
                    && reset_now.elapsed() < INPUT_MEDIA_HOLD + Duration::from_secs(1),
                "stalled client connection delayed idle media release: {:?}",
                reset_now.elapsed()
            );
            drop(stalled_reader);

            let send = |request: &str| {
                let socket_path = client_socket.clone();
                let request = request.to_owned();
                async move {
                    let stream = tokio::net::UnixStream::connect(&socket_path).await.unwrap();
                    let mut reader = BufReader::new(stream);
                    let mut greeting = String::new();
                    reader.read_line(&mut greeting).await.unwrap();
                    reader
                        .get_mut()
                        .write_all(request.as_bytes())
                        .await
                        .unwrap();
                    let mut reply = String::new();
                    reader.read_line(&mut reply).await.unwrap();
                    serde_json::from_str::<Value>(&reply).unwrap()
                }
            };
            let connected = send("{\"op\":\"connect\"}\n").await;
            assert_eq!(connected["connected"], true, "{connected}");
            let disconnected = send("{\"op\":\"disconnect\"}\n").await;
            assert_eq!(disconnected["disconnected"], true, "{disconnected}");
            Ok::<(), Box<dyn std::error::Error + Send + Sync>>(())
        };
        let (result, ()) = tokio::try_join!(
            Box::pin(serve_session(session, &socket_str, None)),
            Box::pin(client)
        )
        .unwrap();
        assert_eq!(result["closed"], true);
        assert!(
            phones.try_recv().is_err(),
            "releasing idle input media dropped the live tunnel"
        );
        PHONE.with(|slot| slot.borrow_mut().take());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn client_disconnect_during_in_flight_input_releases_media_and_never_replays() {
        std::thread::Builder::new()
            .stack_size(8 * 1024 * 1024)
            .spawn(|| {
                tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .start_paused(true)
                    .build()
                    .unwrap()
                    .block_on(
                        client_disconnect_during_in_flight_input_releases_media_and_never_replays_inner(),
                    );
            })
            .unwrap()
            .join()
            .unwrap();
    }

    async fn client_disconnect_during_in_flight_input_releases_media_and_never_replays_inner() {
        use tokio::io::AsyncBufReadExt;
        let (sender, mut phones) = mpsc::unbounded_channel();
        PHONE.with(|slot| *slot.borrow_mut() = Some(sender));

        let now = tokio::time::Instant::now();
        let (display, display_phone) = tokio::io::duplex(1 << 16);
        let (media_open, mut media_closed) = mpsc::unbounded_channel::<()>();
        let mut receivers = tokio::task::JoinSet::new();
        receivers.spawn(async move {
            let _open = media_open;
            std::future::pending::<()>().await;
        });
        let media = InputMedia {
            client: DisplayServiceClient::from_stream(Box::new(display))
                .await
                .unwrap(),
            receivers,
            ready_at: now,
            release_at: now + INPUT_MEDIA_HOLD,
            display_id: 1,
            hub: Default::default(),
            alive: Arc::new(std::sync::atomic::AtomicBool::new(true)),
        };
        drop(display_phone);
        let (mut connection, mut wire) = tunnel();
        connection.media = Some(media);
        let touch_port = connection.rsd.services[crate::Hid::rsd_service_name().as_ref()].port;

        let (first_send_tx, first_send_rx) = tokio::sync::oneshot::channel::<()>();
        let phone_task = tokio::spawn(async move {
            let host: Ipv6Addr = "fd00::1".parse().unwrap();
            let phone: Ipv6Addr = "fd00::2".parse().unwrap();
            let mut carried: HashMap<u16, Vec<u8>> = HashMap::new();
            let mut touch_syns = 0usize;
            let mut notified = Some(first_send_tx);
            loop {
                let mut header = [0u8; 40];
                if wire.read_exact(&mut header).await.is_err() {
                    break;
                }
                let mut packet = vec![0u8; u16::from_be_bytes([header[4], header[5]]) as usize];
                if wire.read_exact(&mut packet).await.is_err() {
                    break;
                }
                if header[6] != ProtocolNumber::Tcp as u8 {
                    continue;
                }
                let segment = TcpPacket::parse(&packet).unwrap();
                let (seq, flags) = match segment.flags {
                    TcpFlags { syn: true, .. } if segment.destination_port == touch_port => {
                        touch_syns += 1;
                        (
                            0,
                            TcpFlags {
                                syn: true,
                                ack: true,
                                ..Default::default()
                            },
                        )
                    }
                    TcpFlags { syn: true, .. } => (
                        0,
                        TcpFlags {
                            rst: true,
                            ack: true,
                            ..Default::default()
                        },
                    ),
                    _ if segment.payload.is_empty() => continue,
                    _ => (
                        1,
                        TcpFlags {
                            ack: true,
                            ..Default::default()
                        },
                    ),
                };
                let ack = segment
                    .sequence_number
                    .wrapping_add(segment.payload.len().max(segment.flags.syn as usize) as u32);
                let reply = TcpPacket::create(
                    IpAddr::V6(phone),
                    IpAddr::V6(host),
                    segment.destination_port,
                    segment.source_port,
                    seq,
                    ack,
                    flags,
                    u16::MAX,
                    &[],
                    &[],
                );
                let reply = Ipv6Packet::create(phone, host, ProtocolNumber::Tcp, 64, &reply);
                if wire.write_all(&reply).await.is_err() {
                    break;
                }
                let stream_bytes = carried.entry(segment.source_port).or_default();
                stream_bytes.extend(&segment.payload);
                if notified.is_some()
                    && stream_bytes
                        .windows(b"send\0".len())
                        .any(|w| w == b"send\0")
                {
                    let _ = notified.take().unwrap().send(());
                }
            }
            let total_send_calls: usize = carried
                .values()
                .map(|bytes| {
                    bytes
                        .windows(b"send\0".len())
                        .filter(|w| *w == b"send\0")
                        .count()
                })
                .sum();
            (touch_syns, total_send_calls)
        });

        let session = Session {
            transport: Transport::Local("fixture-phone".into()),
            control: None,
            connection: Some(connection),
            stream: Streaming::default(),
        };
        let dir = socket_dir("interrupted-input");
        let socket_path = dir.join("session.sock");
        let socket_str = socket_path.to_str().unwrap().to_owned();
        let client_socket = socket_path.clone();

        let client = async move {
            while !client_socket.exists() {
                tokio::task::yield_now().await;
            }
            let stream = tokio::net::UnixStream::connect(&client_socket)
                .await
                .unwrap();
            let mut reader = BufReader::new(stream);
            let mut greeting = String::new();
            reader.read_line(&mut greeting).await.unwrap();
            reader
                .get_mut()
                .write_all(b"{\"op\":\"tap\",\"x\":100,\"y\":200,\"duration_ms\":1000}\n")
                .await
                .unwrap();
            // Wait until the contact report reached the phone, then drop the client socket mid-tap.
            first_send_rx.await.unwrap();
            drop(reader);

            assert!(
                media_closed.recv().await.is_none(),
                "interrupted input did not discard the media session"
            );
            assert!(
                now.elapsed() < Duration::from_millis(1000),
                "interrupted input was not cancelled immediately before hold completion: {:?}",
                now.elapsed()
            );

            let stream = tokio::net::UnixStream::connect(&client_socket)
                .await
                .unwrap();
            let mut reader = BufReader::new(stream);
            let mut greeting = String::new();
            reader.read_line(&mut greeting).await.unwrap();
            reader
                .get_mut()
                .write_all(b"{\"op\":\"connect\"}\n")
                .await
                .unwrap();
            let mut reply = String::new();
            reader.read_line(&mut reply).await.unwrap();
            let connected: Value = serde_json::from_str(&reply).unwrap();
            assert_eq!(connected["connected"], true);

            let stream = tokio::net::UnixStream::connect(&client_socket)
                .await
                .unwrap();
            let mut reader = BufReader::new(stream);
            let mut greeting = String::new();
            reader.read_line(&mut greeting).await.unwrap();
            reader
                .get_mut()
                .write_all(b"{\"op\":\"disconnect\"}\n")
                .await
                .unwrap();
            let mut reply = String::new();
            reader.read_line(&mut reply).await.unwrap();
            let disconnected: Value = serde_json::from_str(&reply).unwrap();
            assert_eq!(disconnected["disconnected"], true);
            Ok::<(), Box<dyn std::error::Error + Send + Sync>>(())
        };

        let (result, ()) = tokio::try_join!(
            Box::pin(serve_session(session, &socket_str, None)),
            Box::pin(client)
        )
        .unwrap();
        assert_eq!(result["closed"], true);
        let (touch_syns, total_send_calls) = phone_task.await.unwrap();
        assert_eq!(
            touch_syns, 1,
            "interrupted tap opened Touch service {touch_syns} times (replayed)"
        );
        assert_eq!(
            total_send_calls, 1,
            "interrupted tap was not aborted mid-hold (expected 1 HID send, got {total_send_calls})"
        );
        assert!(
            phones.try_recv().is_err(),
            "interrupted tap rebuilt the tunnel or replayed on a second connection"
        );
        PHONE.with(|slot| slot.borrow_mut().take());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Input media whose video arrives on the returned sender, as the phone's would. The
    /// receiver ends (recv returns None) when the media session is closed.
    async fn watched_media(
        hub: &Arc<VideoHub>,
        now: tokio::time::Instant,
    ) -> (
        InputMedia,
        mpsc::UnboundedReceiver<()>,
        mpsc::UnboundedSender<crate::video::Datagram>,
        mpsc::UnboundedReceiver<(u16, Vec<u8>)>,
    ) {
        let (display, display_phone) = tokio::io::duplex(1 << 16);
        let (media_open, media_closed) = mpsc::unbounded_channel::<()>();
        let (incoming_tx, incoming) = mpsc::unbounded_channel();
        let (sent, sent_rx) = mpsc::unbounded_channel();
        let alive = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let pump = crate::video::pump(
            crate::video::Source::Test { incoming, sent },
            hub.clone(),
            crate::video::Feedback {
                our_ssrc: 0x1234,
                sender_port: 50001,
            },
            alive.clone(),
        );
        let mut receivers = tokio::task::JoinSet::new();
        receivers.spawn(async move {
            let _open = media_open;
            pump.await;
            std::future::pending::<()>().await;
        });
        let media = InputMedia {
            client: DisplayServiceClient::from_stream(Box::new(display))
                .await
                .unwrap(),
            receivers,
            ready_at: now,
            release_at: now + INPUT_MEDIA_HOLD,
            display_id: 1,
            hub: hub.clone(),
            alive,
        };
        drop(display_phone);
        (media, media_closed, incoming_tx, sent_rx)
    }

    fn datagrams(units: &[Vec<Vec<u8>>]) -> Vec<crate::video::Datagram> {
        units
            .iter()
            .flatten()
            .map(|data| crate::video::Datagram {
                source_port: 50001,
                data: data.clone(),
            })
            .collect()
    }

    // Reads, a failed read, an explicit release and a long idle keep a watched screen's media
    // session; the last viewer leaving releases it VIEWER_RELEASE later, however recent the last
    // input was (closing the panel frees the camera and microphone at once).
    #[tokio::test(start_paused = true)]
    async fn a_watched_screen_keeps_its_media_until_a_second_after_the_last_viewer_leaves() {
        let (sender, _phones) = mpsc::unbounded_channel();
        PHONE.with(|slot| *slot.borrow_mut() = Some(sender));
        let hub: Arc<VideoHub> = Default::default();
        let start = tokio::time::Instant::now();
        let (media, mut media_closed, _video, _rtcp) = watched_media(&hub, start).await;
        let (mut connection, phone) = tunnel();
        connection.media = Some(media);
        let rsd_port = connection.rsd_port;
        let ax_port =
            connection.rsd.services["com.apple.accessibility.axAuditDaemon.remoteAXService"].port;
        tokio::spawn(answer(phone, vec![rsd_port, ax_port], None));
        let mut session = Session {
            transport: Transport::Local("fixture-phone".into()),
            control: None,
            connection: Some(connection),
            stream: Streaming {
                hub: hub.clone(),
                ..Default::default()
            },
        };
        let viewer = hub.subscribe();
        tokio::time::advance(INPUT_MEDIA_HOLD * 2).await;
        assert!(
            Box::pin(session.request(json!({"op":"ax_tree","wait_ms":200})))
                .await
                .is_err()
        );
        Box::pin(session.request(json!({"op":"release_input"}))).await.unwrap();
        Box::pin(with_media_deadline(&mut session, tokio::time::sleep(Duration::from_secs(30)))).await;
        assert!(
            session.connection.as_ref().unwrap().media.is_some(),
            "a watched screen's media session was released"
        );
        assert!(media_closed.try_recv().is_err());
        // An input just before the panel closes does not hold the session after it.
        session.connection.as_mut().unwrap().media.as_mut().unwrap().release_at =
            tokio::time::Instant::now() + INPUT_MEDIA_HOLD;
        drop(viewer);
        let left = tokio::time::Instant::now();
        let ((), closed_after) = tokio::join!(
            Box::pin(with_media_deadline(&mut session, tokio::time::sleep(Duration::from_secs(3)))),
            async {
                assert!(media_closed.recv().await.is_none());
                left.elapsed()
            }
        );
        assert!(
            closed_after >= VIEWER_RELEASE
                && closed_after < VIEWER_RELEASE + Duration::from_millis(600),
            "released {closed_after:?} after the last viewer left"
        );
        assert!(session.connection.as_ref().unwrap().media.is_none());
        PHONE.with(|slot| slot.borrow_mut().take());
    }

    /// A session on a fake phone that accepts touches, with media sessions from `media_phone`.
    fn touch_session(hub: &Arc<VideoHub>) -> Session {
        let (connection, phone) = tunnel();
        let touch = connection.rsd.services[crate::Hid::rsd_service_name().as_ref()].port;
        tokio::spawn(answer(phone, vec![touch], None));
        Session {
            transport: Transport::Local("fixture-phone".into()),
            control: None,
            connection: Some(connection),
            stream: Streaming {
                hub: hub.clone(),
                ..Default::default()
            },
        }
    }

    async fn tap(session: &mut Session) -> Duration {
        let started = tokio::time::Instant::now();
        let reply = Box::pin(session.request(json!({"op":"tap","x":100,"y":200})))
            .await
            .unwrap();
        assert_eq!(reply["sent"], true, "{reply}");
        started.elapsed()
    }

    // An agent's calls come seconds apart, after its model has thought. One within INPUT_MEDIA_HOLD
    // of the last input reuses the media session, without a reopen or its warmup; one after the
    // hold opens a new session.
    #[tokio::test(start_paused = true)]
    async fn inputs_within_the_hold_share_one_media_session_and_one_after_it_reopens() {
        media_phone(Duration::from_millis(500));
        let hub: Arc<VideoHub> = Default::default();
        let mut session = touch_session(&hub);
        let first = tap(&mut session).await;
        assert_eq!(media_opened(), 1);
        assert!(first >= Duration::from_millis(1500), "the first tap skipped the warmup: {first:?}");
        // The model thinks for three seconds; the helper idles meanwhile.
        Box::pin(with_media_deadline(&mut session, tokio::time::sleep(Duration::from_secs(3)))).await;
        let second = tap(&mut session).await;
        assert_eq!(media_opened(), 1, "a tap 3 s after the last one reopened the media session");
        assert!(second < Duration::from_millis(500), "the second tap waited {second:?}");
        Box::pin(with_media_deadline(&mut session, tokio::time::sleep(Duration::from_secs(11)))).await;
        assert!(
            session.connection.as_ref().unwrap().media.is_none(),
            "the media session outlived the hold after the last input"
        );
        tap(&mut session).await;
        assert_eq!(media_opened(), 2, "a tap after the hold did not open a new session");
        MEDIA.with(|slot| slot.borrow_mut().take());
    }

    // A request accepted as stream maintenance falls due is read and answered before the stream is
    // maintained: a restart begun while its client sends it would hold it behind a reopen.
    #[tokio::test(start_paused = true)]
    async fn a_request_is_answered_before_overdue_maintenance_restarts_the_stream() {
        use tokio::io::AsyncBufReadExt;
        media_phone(Duration::from_secs(6));
        let hub: Arc<VideoHub> = Default::default();
        let (media, mut media_closed, _video, _rtcp) =
            watched_media(&hub, tokio::time::Instant::now()).await;
        let mut session = touch_session(&hub);
        session.connection.as_mut().unwrap().media = Some(media);
        let _viewer = hub.subscribe();
        // A viewer asked for a key frame the phone ignores, and the last request kept the helper
        // busy past the next maintenance.
        hub.want_keyframe();
        tokio::time::advance(Duration::from_secs(3)).await;
        session.stream.maintain_at = Some(tokio::time::Instant::now());
        let (helper, client) = tokio::net::UnixStream::pair().unwrap();
        let client = async move {
            let mut client = BufReader::new(client);
            let mut hello = String::new();
            client.read_line(&mut hello).await.unwrap();
            client.get_mut().write_all(b"{\"op\":\"tap\",\"x\":100,\"y\":200}\n").await.unwrap();
            client
        };
        let accepted = tokio::time::Instant::now();
        let (taken, _client) = tokio::join!(Box::pin(take_request(&mut session, helper)), client);
        let (_, line) = taken.expect("the request was not read");
        assert!(line.contains("\"tap\""), "{line}");
        assert!(
            matches!(media_closed.try_recv(), Err(mpsc::error::TryRecvError::Empty)),
            "the media session was restarted before the request was read"
        );
        assert_eq!(media_opened(), 0);
        // The tap goes over the open session at once; maintenance restarts the stream afterwards.
        tap(&mut session).await;
        assert!(
            accepted.elapsed() < Duration::from_millis(500),
            "the tap was answered {:?} after it was accepted",
            accepted.elapsed()
        );
        Box::pin(with_media_deadline(&mut session, tokio::time::sleep(Duration::from_secs(1)))).await;
        assert_eq!(media_opened(), 1, "the overdue keyframe request never restarted the stream");
        MEDIA.with(|slot| slot.borrow_mut().take());
    }

    // An agent taps every two seconds while a viewer keeps asking for key frames the phone ignores
    // (it lags behind each new one). One restart answers the first request; the viewer cannot keep
    // restarting the session the taps use, and no tap waits for more than one reopen. With restarts
    // spaced from their start, a reopen slower than that spacing made them run back to back.
    async fn lagging_viewer_during_taps(reopen: Duration) {
        media_phone(reopen);
        let hub: Arc<VideoHub> = Default::default();
        let (media, _media_closed, _video, _rtcp) =
            watched_media(&hub, tokio::time::Instant::now()).await;
        let mut session = touch_session(&hub);
        session.connection.as_mut().unwrap().media = Some(media);
        let _viewer = hub.subscribe();
        let started = tokio::time::Instant::now();
        // How much longer than its second of idling an agent's step (the idling, then a tap) took:
        // the time the helper spent elsewhere when the tap came, and the tap itself.
        let mut slowest = Duration::ZERO;
        for _ in 0..30 {
            let step = tokio::time::Instant::now();
            for _ in 0..2 {
                hub.want_keyframe();
                Box::pin(with_media_deadline(&mut session, tokio::time::sleep(Duration::from_millis(500)))).await;
            }
            tap(&mut session).await;
            slowest = slowest.max(step.elapsed() - Duration::from_secs(1));
        }
        let opened = media_opened();
        MEDIA.with(|slot| slot.borrow_mut().take());
        assert_eq!(
            opened, 1,
            "a lagging viewer restarted the media session {opened} times in {:?}",
            started.elapsed()
        );
        // A tap waits for at most one reopen, its warmup and the touch itself.
        assert!(
            slowest < reopen + Duration::from_millis(1000 + 300 + 500),
            "a tap waited {slowest:?} beyond its step's idling"
        );
        assert!(started.elapsed() < Duration::from_secs(60) + reopen + Duration::from_secs(3));
    }

    #[tokio::test(start_paused = true)]
    async fn a_lagging_viewer_restarts_the_session_input_uses_at_most_once_a_minute() {
        lagging_viewer_during_taps(Duration::from_millis(1200)).await;
    }

    #[tokio::test(start_paused = true)]
    async fn a_slow_reopen_is_not_followed_by_another_restart_while_input_is_sent() {
        lagging_viewer_during_taps(Duration::from_secs(6)).await;
    }

    // Without input, a viewer that keeps asking still gets restarts, further and further apart, and
    // a minute with nothing asked starts the spacing afresh.
    #[tokio::test(start_paused = true)]
    async fn keyframe_restarts_back_off_while_requests_keep_coming() {
        media_phone(Duration::from_millis(1200));
        let hub: Arc<VideoHub> = Default::default();
        let (mut media, _media_closed, _video, _rtcp) =
            watched_media(&hub, tokio::time::Instant::now()).await;
        media.release_at = tokio::time::Instant::now();
        let mut session = touch_session(&hub);
        session.connection.as_mut().unwrap().media = Some(media);
        let _viewer = hub.subscribe();
        for _ in 0..75 {
            hub.want_keyframe();
            Box::pin(with_media_deadline(&mut session, tokio::time::sleep(Duration::from_secs(1)))).await;
        }
        // Restarts about 5, 10 and 20 s apart: four in 75 s, where a five-second spacing made 14.
        assert_eq!(media_opened(), 4);
        Box::pin(with_media_deadline(&mut session, tokio::time::sleep(Duration::from_secs(61)))).await;
        hub.want_keyframe();
        Box::pin(with_media_deadline(&mut session, tokio::time::sleep(Duration::from_secs(4)))).await;
        assert_eq!(media_opened(), 5, "a request after a quiet minute was not answered by a restart");
        MEDIA.with(|slot| slot.borrow_mut().take());
    }

    /// A directory for a test's Unix socket. Under /tmp, not TMPDIR: a long TMPDIR (macOS's per-user
    /// one is long already) pushes the socket path past the 104-byte sun_path limit, bind fails and
    /// the test waits for a socket that never appears.
    fn socket_dir(label: &str) -> std::path::PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::path::PathBuf::from("/tmp").join(format!("poki-{label}-{}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    // A panel that opens after the media session was released does not get the old session's
    // cached screen: its backlog starts with the new session's first picture.
    #[tokio::test]
    async fn a_new_subscriber_does_not_get_a_released_sessions_screen() {
        let hub: Arc<VideoHub> = Default::default();
        hub.publish(crate::video::Frame {
            seq: 0,
            pts_us: 0,
            key: true,
            reset: false,
            config: None,
            data: Arc::from(&b"stale"[..]),
        });
        assert_eq!(hub.cached_frames(), 1);
        let mut session = Session {
            transport: Transport::Local("fixture-phone".into()),
            control: None,
            connection: None,
            stream: Streaming {
                hub: hub.clone(),
                ..Default::default()
            },
        };
        let subscription = session.watch();
        assert_eq!(subscription.backlog_len(), 0, "the released session's picture was replayed");
        assert_eq!(hub.subscribers(), 1);
    }

    // While the screen is watched, a tap long after the last input goes straight to the touch
    // service on the open session: no new media session, so no warmup.
    #[tokio::test(start_paused = true)]
    async fn a_tap_while_streaming_reuses_the_open_media_session() {
        let (sender, mut phones) = mpsc::unbounded_channel();
        PHONE.with(|slot| *slot.borrow_mut() = Some(sender));
        let hub: Arc<VideoHub> = Default::default();
        let start = tokio::time::Instant::now();
        let (media, _closed, _video, _rtcp) = watched_media(&hub, start).await;
        let (mut connection, phone) = tunnel();
        connection.media = Some(media);
        let touch = connection.rsd.services[crate::Hid::rsd_service_name().as_ref()].port;
        let phone = tokio::spawn(async move { answer(phone, vec![touch], Some(b"send\0")).await });
        let mut session = Session {
            transport: Transport::Local("fixture-phone".into()),
            control: None,
            connection: Some(connection),
            stream: Streaming {
                hub: hub.clone(),
                ..Default::default()
            },
        };
        let _viewer = hub.subscribe();
        // Boxed, like the helper's own request path: inline these futures overflow a debug test thread.
        Box::pin(with_media_deadline(&mut session, tokio::time::sleep(Duration::from_secs(10)))).await;
        let before = tokio::time::Instant::now();
        let reply = Box::pin(session.request(json!({"op":"tap","x":100,"y":200}))).await;
        PHONE.with(|slot| slot.borrow_mut().take());
        assert!(
            phone.await.unwrap(),
            "the tap did not reach the phone over the open session; reply: {reply:?}"
        );
        assert!(
            before.elapsed() < Duration::from_millis(500),
            "the tap waited {:?}",
            before.elapsed()
        );
        assert!(phones.try_recv().is_err(), "the tap built a new tunnel");
    }

    // media_subscribe over the helper's socket: the reply names the size of the latest key
    // frame, the frames start at that key frame, the helper keeps serving other requests while
    // the subscriber streams, and media_keyframe sends PLI and FIR from the offer's SSRC.
    #[tokio::test]
    async fn a_subscriber_receives_frames_from_a_key_frame_while_requests_go_on() {
        use crate::video::tests::{packetize, sample};
        let (sender, _phones) = mpsc::unbounded_channel();
        PHONE.with(|slot| *slot.borrow_mut() = Some(sender));
        let hub: Arc<VideoHub> = Default::default();
        let (media, _closed, video, mut rtcp) =
            watched_media(&hub, tokio::time::Instant::now()).await;
        let units = packetize(&sample(), 0xabcd, 10);
        // The phone's sender report shows where RTCP goes. The viewer joins at frame 2: the
        // cached chain begins at frame 0.
        let mut report = vec![0x80, 200, 0, 6];
        report.extend_from_slice(&0xabcdu32.to_be_bytes());
        report.extend_from_slice(&[0; 20]);
        video
            .send(crate::video::Datagram {
                source_port: 50007,
                data: report,
            })
            .unwrap();
        for datagram in datagrams(&units[..3]) {
            video.send(datagram).unwrap();
        }
        while hub.size().is_none() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let (connection, _phone) = tunnel();
        let mut connection = connection;
        connection.media = Some(media);
        let session = Session {
            transport: Transport::Local("fixture-phone".into()),
            control: None,
            connection: Some(connection),
            stream: Streaming {
                hub: hub.clone(),
                ..Default::default()
            },
        };
        let dir = socket_dir("subscribe");
        let socket_path = dir.join("session.sock");
        let socket_str = socket_path.to_str().unwrap().to_owned();
        let client = async {
        while !socket_path.exists() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let open = |request: &'static str| {
            let socket_path = socket_path.clone();
            async move {
                let stream = tokio::net::UnixStream::connect(&socket_path).await.unwrap();
                let mut reader = BufReader::new(stream);
                let mut greeting = String::new();
                reader.read_line(&mut greeting).await.unwrap();
                reader
                    .get_mut()
                    .write_all(format!("{request}\n").as_bytes())
                    .await
                    .unwrap();
                let mut reply = String::new();
                reader.read_line(&mut reply).await.unwrap();
                (reader, serde_json::from_str::<Value>(&reply).unwrap())
            }
        };
        let (mut subscriber, reply) = open(r#"{"op":"media_subscribe"}"#).await;
        assert_eq!(reply["subscribed"], true, "{reply}");
        assert_eq!((reply["width"].as_u64(), reply["height"].as_u64()), (Some(180), Some(390)));
        for datagram in datagrams(&units[3..6]) {
            video.send(datagram).unwrap();
        }
        let mut frames = Vec::new();
        while frames.len() < 6 {
            let mut length = [0u8; 4];
            subscriber.read_exact(&mut length).await.unwrap();
            let mut frame = vec![0u8; u32::from_be_bytes(length) as usize];
            subscriber.read_exact(&mut frame).await.unwrap();
            frames.push(frame);
        }
        let flags: Vec<u8> = frames.iter().map(|f| f[0]).collect();
        let key = crate::video::FLAG_KEY | crate::video::FLAG_CONFIG;
        assert_eq!(flags[0], key | crate::video::FLAG_RESET);
        assert_eq!(&flags[1..], &[0, 0, 0, key, 0]);
        let seqs: Vec<u64> = frames
            .iter()
            .map(|f| u64::from_be_bytes(f[1..9].try_into().unwrap()))
            .collect();
        assert!(seqs.windows(2).all(|w| w[1] == w[0] + 1), "{seqs:?}");
        // Other requests are served while the subscriber streams.
        let (_, keyframe) = open(r#"{"op":"media_keyframe"}"#).await;
        assert_eq!(keyframe["requested"], true, "{keyframe}");
        assert_eq!(keyframe["subscribers"], 1, "{keyframe}");
        // Receiver reports go out every second while watched; the keyframe request is the one
        // with payload-specific feedback (PT 206).
        let (port, request) = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let (port, packet) = rtcp.recv().await.unwrap();
                let mut offset = 0;
                while offset + 4 <= packet.len() {
                    if packet[offset + 1] == 206 {
                        return (port, packet);
                    }
                    offset += (u16::from_be_bytes([packet[offset + 2], packet[offset + 3]]) as usize + 1) * 4;
                }
            }
        })
        .await
        .expect("no keyframe request was sent");
        assert_eq!(port, 50007, "RTCP went to {port}, not the phone's RTCP port");
        // RR, SDES, PLI and FIR, from the SSRC this host declared.
        assert_eq!(&request[4..8], &0x1234u32.to_be_bytes());
        let mut offset = 0;
        let mut feedback = Vec::new();
        while offset + 4 <= request.len() {
            let (format, kind) = (request[offset] & 0x1f, request[offset + 1]);
            if kind == 206 {
                feedback.push(format);
                assert_eq!(&request[offset + 4..offset + 8], &0x1234u32.to_be_bytes());
            }
            offset += (u16::from_be_bytes([request[offset + 2], request[offset + 3]]) as usize + 1) * 4;
        }
        assert_eq!(feedback, [1, 4]);
        drop(subscriber);
        while hub.subscribers() != 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let (_, closed) = open(r#"{"op":"disconnect"}"#).await;
        assert_eq!(closed["disconnected"], true);
        };
        let (served, ()) = tokio::join!(Box::pin(serve_session(session, &socket_str, None)), client);
        assert_eq!(served.unwrap()["closed"], true);
        PHONE.with(|slot| slot.borrow_mut().take());
        let _ = std::fs::remove_dir_all(&dir);
    }

    // A tunnel that died while the screen was watched is replaced on the next attempt, instead of
    // retrying the media session on the dead adapter for ever.
    #[tokio::test(start_paused = true)]
    async fn a_watched_screen_rebuilds_a_dead_tunnel() {
        let (sender, mut phones) = mpsc::unbounded_channel();
        PHONE.with(|slot| *slot.borrow_mut() = Some(sender));
        let hub: Arc<VideoHub> = Default::default();
        let mut session = Session {
            transport: Transport::Local("fixture-phone".into()),
            control: None,
            connection: Some(unplugged().await),
            stream: Streaming {
                hub: hub.clone(),
                ..Default::default()
            },
        };
        let _viewer = hub.subscribe();
        assert!(Box::pin(session.ensure_media()).await.is_err());
        assert!(session.connection.is_none(), "the dead tunnel was kept");
        // The next attempt asks for a new tunnel (the fixture phone answers nothing, so the media
        // session itself still fails).
        let _ = Box::pin(session.ensure_media()).await;
        assert!(phones.try_recv().is_ok(), "no new tunnel was built");
        PHONE.with(|slot| slot.borrow_mut().take());
    }

    // A client polling the helper more often than the maintenance interval does not postpone
    // maintenance for ever: an unanswered keyframe request still restarts the media session.
    #[tokio::test(start_paused = true)]
    async fn frequent_requests_do_not_postpone_stream_maintenance() {
        let (sender, _phones) = mpsc::unbounded_channel();
        PHONE.with(|slot| *slot.borrow_mut() = Some(sender));
        let hub: Arc<VideoHub> = Default::default();
        let (media, mut media_closed, _video, _rtcp) =
            watched_media(&hub, tokio::time::Instant::now()).await;
        let (mut connection, _phone) = tunnel();
        connection.media = Some(media);
        let mut session = Session {
            transport: Transport::Local("fixture-phone".into()),
            control: None,
            connection: Some(connection),
            stream: Streaming {
                hub: hub.clone(),
                ..Default::default()
            },
        };
        let _viewer = hub.subscribe();
        hub.want_keyframe();
        // Requests every 100 ms for 5 s, as an agent polling the screen would make.
        let mut restarted = false;
        for _ in 0..50 {
            Box::pin(with_media_deadline(
                &mut session,
                tokio::time::sleep(Duration::from_millis(100)),
            ))
            .await;
            if matches!(
                media_closed.try_recv(),
                Err(mpsc::error::TryRecvError::Disconnected)
            ) {
                restarted = true;
                break;
            }
        }
        assert!(
            restarted,
            "the overdue keyframe request never restarted the media session"
        );
        PHONE.with(|slot| slot.borrow_mut().take());
    }

    /// The next record a subscriber receives, within a minute.
    async fn record(reader: &mut DuplexStream) -> Vec<u8> {
        tokio::time::timeout(Duration::from_secs(60), async {
            let mut length = [0u8; 4];
            reader.read_exact(&mut length).await.unwrap();
            let mut record = vec![0u8; u32::from_be_bytes(length) as usize];
            reader.read_exact(&mut record).await.unwrap();
            record
        })
        .await
        .expect("the subscriber received nothing")
    }

    // The phone left Wi-Fi while the screen was watched: the media session stopped delivering, and
    // the helper reopens it on its own while the subscription stays open. A subscriber that asked
    // for status hears that the picture is not live, why the reopen fails, and that it is live
    // again with the new session's first frame.
    #[tokio::test(start_paused = true)]
    async fn a_watched_screen_whose_media_stops_tells_status_subscribers_until_frames_flow_again() {
        use crate::video::{FLAG_KEY, FLAG_STATUS};
        let (sender, _phones) = mpsc::unbounded_channel();
        PHONE.with(|slot| *slot.borrow_mut() = Some(sender));
        let hub: Arc<VideoHub> = Default::default();
        let (media, _closed, video, _rtcp) = watched_media(&hub, tokio::time::Instant::now()).await;
        let (mut connection, _phone) = tunnel();
        connection.media = Some(media);
        let mut session = Session {
            transport: Transport::Local("fixture-phone".into()),
            control: None,
            connection: Some(connection),
            stream: Streaming {
                hub: hub.clone(),
                ..Default::default()
            },
        };
        let (mut reader, mut writer) = tokio::io::duplex(1 << 20);
        let subscription = hub.subscribe().with_status();
        tokio::spawn(async move { subscription.serve(&mut writer).await });
        // A still screen with a live session: maintenance finds nothing to say.
        Box::pin(with_media_deadline(&mut session, tokio::time::sleep(Duration::from_secs(10)))).await;
        // The phone's video ends: the media session no longer delivers.
        drop(video);
        Box::pin(with_media_deadline(&mut session, tokio::time::sleep(Duration::from_secs(1)))).await;
        let down = record(&mut reader).await;
        assert_eq!(down[0], FLAG_STATUS, "the first record after a still screen was not the drop");
        let down: Value = serde_json::from_slice(&down[19..]).unwrap();
        assert_eq!(down["media"], "down");
        // The fixture phone answers nothing, so the reopen fails and says so.
        let failed: Value = serde_json::from_slice(&record(&mut reader).await[19..]).unwrap();
        assert_eq!(failed["media"], "down");
        assert_ne!(failed["error"], down["error"], "the failed reopen gave no reason");
        // The phone is back: its new session's first frame.
        let first = crate::video::Frame {
            seq: 0,
            pts_us: 0,
            key: true,
            reset: true,
            config: None,
            data: Arc::from(&b"picture"[..]),
        };
        hub.publish(first);
        let live: Value = serde_json::from_slice(&record(&mut reader).await[19..]).unwrap();
        assert_eq!(live, json!({"media":"live"}));
        assert_eq!(record(&mut reader).await[0] & FLAG_KEY, FLAG_KEY);
        PHONE.with(|slot| slot.borrow_mut().take());
    }

    // "No route to host" on macOS names the stale-service cause; elsewhere, and for other dial
    // failures, the message is as before.
    #[test]
    fn a_route_failure_on_macos_names_the_poki_service_losing_local_network_access() {
        let unreachable = DialFailure {
            attempts: "[fe80::1%en0]:49152: No route to host (os error 65)".into(),
            host_unreachable: true,
            refused: false,
        };
        let refused = DialFailure {
            attempts: "192.0.2.10:49152: Connection refused (os error 61)".into(),
            host_unreachable: false,
            refused: false,
        };
        let before = |attempts: &str| format!("Remote pairing is unreachable ({attempts}). Keep the iPhone unlocked and check its configured address or Bonjour name; for Tailscale, keep both devices connected.");
        let mac = unreachable_message(&unreachable, true, 4242);
        assert!(mac.starts_with(&before(&unreachable.attempts)), "{mac}");
        assert!(mac.contains("lost macOS Local Network access after the app that started it quit"), "{mac}");
        assert!(mac.contains("stop the Poki daemon and this RemotePairing helper (pid 4242); both start again on the next call."), "{mac}");
        assert_eq!(unreachable_message(&unreachable, false, 4242), before(&unreachable.attempts));
        assert_eq!(unreachable_message(&refused, true, 4242), before(&refused.attempts));
    }

    // dial records which failures were EHOSTUNREACH.
    #[tokio::test]
    async fn dial_tells_a_refused_port_from_no_route() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let failure = dial("127.0.0.1", port).await.err().expect("a closed port answered");
        assert!(!failure.host_unreachable, "{}", failure.attempts);
        assert!(failure.refused, "{}", failure.attempts);
    }

    #[test]
    fn the_idle_disconnect_defaults_to_ten_minutes_and_zero_turns_it_off() {
        let minutes = |count: u64| Some(Duration::from_secs(count * 60));
        assert_eq!(idle_disconnect(None), minutes(10));
        assert_eq!(idle_disconnect(Some("30")), minutes(30));
        assert_eq!(idle_disconnect(Some("0.5")), Some(Duration::from_secs(30)));
        assert_eq!(idle_disconnect(Some("0")), None);
        for invalid in ["", "-1", "soon", "NaN"] {
            assert_eq!(idle_disconnect(Some(invalid)), minutes(10), "{invalid}");
        }
    }

    /// A helper for a connected wireless phone whose pairing port is `port`.
    fn wireless(port: u16) -> (Session, DuplexStream) {
        let (connection, phone) = tunnel();
        let session = Session {
            transport: Transport::Remote(Config {
                id: "fixture-phone".into(),
                host: "127.0.0.1".into(),
                port,
                pairing_file: String::new(),
            }),
            control: None,
            connection: Some(connection),
            stream: Streaming::default(),
        };
        (session, phone)
    }

    async fn ask(socket_path: &std::path::Path, request: &str) -> Value {
        let mut reader = BufReader::new(tokio::net::UnixStream::connect(socket_path).await.unwrap());
        let mut line = String::new();
        reader.read_line(&mut line).await.unwrap();
        reader.get_mut().write_all(format!("{request}\n").as_bytes()).await.unwrap();
        line.clear();
        reader.read_line(&mut line).await.unwrap();
        serde_json::from_str(&line).unwrap()
    }

    // Nobody used the phone for the idle time: the helper closes its tunnel and ends. Requests and a
    // watched screen each start the time again, however long the screen is watched.
    #[tokio::test]
    async fn an_unused_wireless_phone_is_disconnected_but_not_while_it_is_used_or_watched() {
        const IDLE: Duration = Duration::from_millis(600);
        let pairing = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let (session, mut phone) = wireless(pairing.local_addr().unwrap().port());
        // The watched screen's media opens at once, so its maintenance does not wait for the phone.
        media_phone(Duration::ZERO);
        let hub = session.stream.hub.clone();
        let dir = socket_dir("idle");
        let socket_path = dir.join("session.sock");
        let socket_str = socket_path.to_str().unwrap().to_owned();
        let client = async {
            while !socket_path.exists() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            for _ in 0..4 {
                tokio::time::sleep(IDLE / 2).await;
                assert_eq!(ask(&socket_path, r#"{"op":"connect"}"#).await["connected"], true);
            }
            let viewer = hub.subscribe();
            tokio::time::sleep(IDLE * 3).await;
            assert!(socket_path.exists(), "a watched phone was disconnected");
            drop(viewer);
            tokio::time::Instant::now()
        };
        let served = async {
            let served = Box::pin(serve_session(session, &socket_str, Some(IDLE))).await;
            (served, tokio::time::Instant::now())
        };
        let ((served, ended), unused_since) =
            tokio::time::timeout(Duration::from_secs(20), async { tokio::join!(served, client) })
                .await
                .expect("the unused phone stayed connected");
        assert_eq!(served.unwrap()["closed"], true);
        assert!(ended - unused_since >= IDLE, "disconnected after {:?}", ended - unused_since);
        assert!(!socket_path.exists());
        // The phone's end of the tunnel closes.
        let mut rest = Vec::new();
        tokio::time::timeout(Duration::from_secs(5), phone.read_to_end(&mut rest))
            .await
            .expect("the tunnel stayed open")
            .unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    // On cellular, iOS refuses new pairing connections while the tunnel works: disconnecting would
    // lose the phone until it is back on Wi-Fi.
    #[tokio::test]
    async fn an_unused_phone_that_refuses_new_connections_keeps_its_tunnel() {
        const IDLE: Duration = Duration::from_millis(100);
        let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = closed.local_addr().unwrap().port();
        drop(closed);
        let (session, _phone) = wireless(port);
        let dir = socket_dir("cellular");
        let socket_path = dir.join("session.sock");
        let socket_str = socket_path.to_str().unwrap().to_owned();
        let client = async {
            tokio::time::sleep(IDLE * 10).await;
            assert_eq!(ask(&socket_path, r#"{"op":"connect"}"#).await["connected"], true);
            assert_eq!(ask(&socket_path, r#"{"op":"disconnect"}"#).await["disconnected"], true);
        };
        let (served, ()) = tokio::join!(Box::pin(serve_session(session, &socket_str, Some(IDLE))), client);
        assert_eq!(served.unwrap()["closed"], true);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // A call that connected just before the helper left is still served, and the helper that replaces
    // this one at the same path keeps its socket.
    #[tokio::test]
    async fn a_leaving_helper_serves_a_late_client_and_leaves_its_successors_socket() {
        const IDLE: Duration = Duration::from_millis(100);
        let pairing = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let (session, _phone) = wireless(pairing.local_addr().unwrap().port());
        let dir = socket_dir("leaving");
        let socket_path = dir.join("session.sock");
        let kept = dir.join("kept.sock");
        let socket_str = socket_path.to_str().unwrap().to_owned();
        let client = async {
            while !socket_path.exists() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            // A second name for the socket reaches it after its own name is gone.
            std::fs::hard_link(&socket_path, &kept).unwrap();
            while socket_path.exists() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            let successor = tokio::net::UnixListener::bind(&socket_path).unwrap();
            assert_eq!(ask(&kept, r#"{"op":"connect"}"#).await["connected"], true);
            successor
        };
        let (served, _successor) = tokio::join!(Box::pin(serve_session(session, &socket_str, Some(IDLE))), client);
        assert_eq!(served.unwrap()["closed"], true);
        assert!(socket_path.exists(), "the old helper removed its successor's socket");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sending_host_is_read_from_pairing_metadata_when_present() {
        let pairing = RpPairingFile::generate("linux-host");
        let mut dictionary: plist::Dictionary = plist::from_bytes(&pairing.to_bytes()).unwrap();
        dictionary.insert("sending_host".into(), "linux-host".into());
        let mut bytes = Vec::new();
        plist::to_writer_xml(&mut bytes, &dictionary).unwrap();
        assert_eq!(pairing_sending_host(&bytes).as_deref(), Some("linux-host"));
        assert_eq!(pairing_sending_host(&pairing.to_bytes()), None);
    }
}
