mod apps;
mod ax;
mod configuration;
mod device_ops;
mod ddi;
mod display;
mod gesture;
mod installation;
mod lock_state;
mod pair_host;
mod passcode;
mod pasteboard;
mod remote;
mod stream;
mod usb_inventory;
mod video;

use gesture::{Drag, Pinch, Strokes, pinch_contacts};
use idevice::{
    IdeviceService, ReadWrite, RsdService,
    core_device::hid::{
        ButtonState, IndigoHidClient, KeyboardUsage, MainKeyboardService,
        TOUCHSCREEN_STATE_CONTACT, TOUCHSCREEN_STATE_RELEASE, UniversalHidServiceClient,
    },
    core_device_proxy::CoreDeviceProxy,
    rsd::RsdHandshake,
    usbmuxd::{UsbmuxdAddr, UsbmuxdConnection},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{io::Read, time::Duration};
use stream::NoDisplayService;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
/// The bridge routes input, screenshots and accessibility reads to the active panel of a phone
/// that has more than one.
const ROUTES_BY_PANEL: bool = true;
type Hid = UniversalHidServiceClient<Box<dyn ReadWrite>>;
struct Touch {
    client: Hid,
    surface: u64,
    rotation: u16,
}
impl Touch {
    async fn connect_rsd(
        adapter: &mut idevice::tcp::handle::AdapterHandle,
        rsd: &mut RsdHandshake,
    ) -> Result<Self> {
        let display = display::active(adapter, rsd).await?;
        let mut client = Hid::connect_rsd(adapter, rsd).await?;
        let route = display::route(display.as_ref());
        let surface = match route.touch_panel {
            Some(panel) => {
                display::touch_surface(panel, &client.list_connected_services().await?)?
            }
            None => idevice::core_device::hid::DIGITIZER_SURFACE_MAIN_TOUCHSCREEN,
        };
        let rotation = route.rotation;
        Ok(Self {
            client,
            surface,
            rotation,
        })
    }
    async fn send_touchscreen(
        &mut self,
        state: u8,
        x: u16,
        y: u16,
        timestamp: Option<u64>,
    ) -> Result<()> {
        let (x, y) = display::to_panel(self.rotation, x, y);
        self.client
            .send_report(
                self.surface,
                idevice::core_device::hid::build_touchscreen_report(state, x, y, timestamp),
            )
            .await?;
        Ok(())
    }
    async fn send_multitouch(
        &mut self,
        contacts: &[idevice::core_device::hid::TouchscreenContact],
        timestamp: Option<u64>,
    ) -> Result<()> {
        let contacts: Vec<_> = contacts
            .iter()
            .map(|c| {
                let (x, y) = display::to_panel(self.rotation, c.x, c.y);
                idevice::core_device::hid::TouchscreenContact {
                    identity: c.identity,
                    touching: c.touching,
                    x,
                    y,
                }
            })
            .collect();
        self.client
            .send_report(
                self.surface,
                idevice::core_device::hid::build_multitouch_report(&contacts, timestamp)?,
            )
            .await?;
        Ok(())
    }
}
impl std::ops::Deref for Touch {
    type Target = Hid;
    fn deref(&self) -> &Hid {
        &self.client
    }
}
impl std::ops::DerefMut for Touch {
    fn deref_mut(&mut self) -> &mut Hid {
        &mut self.client
    }
}

type Indigo = IndigoHidClient<Box<dyn ReadWrite>>;
fn trace(stage: &str) {
    if std::env::var_os("POKI_MCP_NATIVE_TRACE").is_some() {
        static START: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
        let elapsed = START.get_or_init(std::time::Instant::now).elapsed();
        eprintln!("native stage: {stage} (+{} ms)", elapsed.as_millis());
    }
}
struct InputMedia {
    client: idevice::core_device::DisplayServiceClient<Box<dyn ReadWrite>>,
    receivers: tokio::task::JoinSet<()>,
    ready_at: tokio::time::Instant,
    /// When the session is released if nobody watches the screen: INPUT_MEDIA_HOLD after the last
    /// input, or sooner once the last viewer leaves (remote.rs). Reads neither extend nor end it.
    release_at: tokio::time::Instant,
    /// The display the video shows; a fold or panel switch restarts the session (remote.rs).
    display_id: i64,
    /// Receives this session's video. Subscribers keep the session open (`streaming`).
    hub: std::sync::Arc<video::VideoHub>,
    /// False once the video receiver stopped: the session no longer delivers frames.
    alive: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

impl InputMedia {
    /// Someone watches the screen: the session stays open however long input is idle.
    fn streaming(&self) -> bool {
        self.hub.subscribers() > 0
    }

    fn alive(&self) -> bool {
        self.alive.load(std::sync::atomic::Ordering::Acquire)
    }

    async fn connect(
        adapter: &mut idevice::tcp::handle::AdapterHandle,
        rsd: &mut RsdHandshake,
        hub: &std::sync::Arc<video::VideoHub>,
    ) -> Result<Self> {
        #[cfg(test)]
        if let Some(opened) = remote::tests::open_media(hub).await {
            return opened;
        }
        let display = display::active(adapter, rsd).await?;
        let display_id = display::route(display.as_ref()).media_display;
        let stream = stream::start_screen_media_stream(adapter, rsd, display_id)
            .await
            .map_err(|e| {
                if e.is::<NoDisplayService>() {
                    e
                } else if let Some(io) = e.downcast_ref::<std::io::Error>() {
                    std::io::Error::new(
                        io.kind(),
                        format!("Cannot establish input media session: {e}"),
                    )
                    .into()
                } else {
                    format!("Cannot establish input media session: {e}").into()
                }
            })?;
        let mut receivers = tokio::task::JoinSet::new();
        // The transport queues UDP without a bound. Consume packets while holding the input gate
        // open: audio is discarded, video goes to the screen's subscribers.
        let audio = stream.audio_udp;
        receivers.spawn(async move { while audio.recv().await.is_ok() {} });
        let alive = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
        receivers.spawn(video::pump(
            video::Source::Udp(stream.video_udp),
            hub.clone(),
            video::Feedback {
                our_ssrc: stream.our_ssrc,
                sender_port: stream.video_sender_port,
            },
            alive.clone(),
        ));
        trace("input media connected");
        let ready_at = tokio::time::Instant::now() + Duration::from_millis(1000);
        Ok(Self {
            client: stream.client,
            receivers,
            ready_at,
            // Held only once an input is sent: a session opened for an input that is then refused,
            // or for a viewer who leaves, is not held for INPUT_MEDIA_HOLD.
            release_at: ready_at,
            display_id,
            hub: hub.clone(),
            alive,
        })
    }
}

/// Connecting or opening a phone service failed, so no input reached the phone.
#[derive(Debug)]
struct NotSent(Box<dyn std::error::Error + Send + Sync>);
impl std::fmt::Display for NotSent {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.0.fmt(f)
    }
}
impl std::error::Error for NotSent {}
fn not_sent_error(
    error: impl Into<Box<dyn std::error::Error + Send + Sync>>,
) -> Box<dyn std::error::Error + Send + Sync> {
    Box::new(NotSent(error.into()))
}

async fn close_input(media: &mut Option<InputMedia>) -> Result<()> {
    if let Some(mut media) = media.take() {
        let result =
            tokio::time::timeout(Duration::from_secs(2), media.client.stop_media_stream()).await;
        media.receivers.shutdown().await;
        trace("input media closed");
        result??;
    }
    Ok(())
}

struct Keyboard {
    hid: Touch,
    service: MainKeyboardService,
}
impl Keyboard {
    async fn connect(
        adapter: &mut idevice::tcp::handle::AdapterHandle,
        rsd: &mut RsdHandshake,
    ) -> Result<Self> {
        trace("keyboard connect");
        let mut hid = Touch::connect_rsd(adapter, rsd)
            .await
            .map_err(not_sent_error)?;
        trace("keyboard create");
        let service = hid.create_main_keyboard().await.map_err(not_sent_error)?;
        trace("keyboard ready");
        tokio::time::sleep(Duration::from_millis(150)).await;
        Ok(Self { hid, service })
    }
    async fn close(&mut self) -> Result<()> {
        self.hid.remove_main_keyboard(&mut self.service).await?;
        Ok(())
    }
}

#[derive(Clone, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    DisplayInfo,
    /// Whether the phone has more than one built-in panel.
    Panels,
    Screenshot {
        path: String,
    },
    DeviceInfo,
    ListApps,
    InstallApp {
        ipa_path: String,
        bundle_id: String,
        staging_id: String,
    },
    UninstallApp {
        bundle_id: String,
    },
    LaunchApp(apps::LaunchRequest),
    Configuration {
        method: String,
        #[serde(default)]
        value: Option<Value>,
    },
    AxTree {
        #[serde(default)]
        include_offscreen: bool,
        /// How long the read may take, so a silent subscription does not hold the helper, which
        /// serves one request at a time, for the full default wait. See `ax::tree_wait`.
        #[serde(default)]
        wait_ms: Option<u64>,
    },
    /// Names the app running as `pid`, for an accessibility root that carries no bundle ID.
    AppForPid {
        pid: u32,
    },
    /// Reads (`get`, `items`) or sets the general pasteboard's text.
    Pasteboard {
        action: String,
        #[serde(default)]
        text: Option<String>,
    },
    Tap {
        x: u16,
        y: u16,
        #[serde(default = "tap_duration")]
        duration_ms: u64,
    },
    DoubleTap {
        x: u16,
        y: u16,
        #[serde(default = "tap_duration")]
        duration_ms: u64,
    },
    LongPress {
        x: u16,
        y: u16,
        #[serde(default = "long_duration")]
        duration_ms: u64,
    },
    Drag {
        x1: u16,
        y1: u16,
        x2: u16,
        y2: u16,
        #[serde(default = "drag_duration")]
        duration_ms: u64,
        #[serde(default)]
        hold_ms: u64,
        #[serde(default)]
        end_hold_ms: u64,
    },
    Pinch {
        x: u16,
        y: u16,
        start_distance: f64,
        end_distance: f64,
        #[serde(default)]
        angle: f64,
        #[serde(default = "drag_duration")]
        duration_ms: u64,
    },
    DrawStrokes {
        strokes: Strokes,
    },
    Key {
        key: String,
        #[serde(default)]
        modifiers: Vec<String>,
        #[serde(default = "one")]
        count: usize,
    },
    Button {
        button: String,
        #[serde(default = "one")]
        count: usize,
        #[serde(default = "button_interval")]
        interval_ms: u64,
    },
    TypeText {
        text: String,
        #[serde(default)]
        clear: bool,
        #[serde(default)]
        submit: bool,
        #[serde(default)]
        target: Option<pasteboard::Target>,
    },
    /// Types text as hardware key presses into whatever is being edited, without the pasteboard.
    TypeKeys {
        text: String,
        #[serde(default)]
        clear: bool,
    },
    /// Types a saved passcode on the lock screen, only once its entry is confirmed in front.
    EnterPasscode {
        passcode: String,
    },
}
fn tap_duration() -> u64 {
    50
}
fn long_duration() -> u64 {
    600
}
fn drag_duration() -> u64 {
    500
}
fn one() -> usize {
    1
}
fn button_interval() -> u64 {
    120
}

impl Request {
    fn read_only(&self) -> bool {
        matches!(
            self,
            Self::AxTree { .. }
                | Self::AppForPid { .. }
                | Self::Screenshot { .. }
                | Self::DeviceInfo
                | Self::DisplayInfo
                | Self::Panels
                | Self::ListApps
        )
    }

    fn uses_input_media(&self) -> bool {
        !matches!(
            self,
            Self::DisplayInfo
                | Self::Panels
                | Self::DeviceInfo
                | Self::Screenshot { .. }
                | Self::ListApps
                | Self::InstallApp { .. }
                | Self::UninstallApp { .. }
                | Self::AxTree { .. }
                | Self::AppForPid { .. }
                | Self::Pasteboard { .. }
                | Self::Configuration { .. }
                | Self::LaunchApp(_)
        )
    }

    fn validate(&self) -> Result<()> {
        match self {
            Self::LaunchApp(request) => request.validate()?,
            Self::InstallApp { bundle_id, .. } | Self::UninstallApp { bundle_id }
                if bundle_id.is_empty() =>
            {
                return Err("bundle_id must not be empty".into());
            }
            Self::Configuration { method, value } => match method.as_str() {
                "get_increase_contrast" | "get_larger_accessibility_sizes" if value.is_none() => {}
                "set_larger_accessibility_sizes"
                    if value.as_ref().and_then(Value::as_bool).is_some() => {}
                _ => return Err("Invalid configuration method or value".into()),
            },
            Self::Tap { duration_ms, .. }
            | Self::DoubleTap { duration_ms, .. }
            | Self::LongPress { duration_ms, .. }
            | Self::Drag { duration_ms, .. }
            | Self::Pinch { duration_ms, .. }
                if !(1..=60000).contains(duration_ms) =>
            {
                return Err("duration_ms must be 1..60000".into());
            }
            Self::Key {
                key,
                modifiers,
                count,
            } => {
                key_usage(key)?;
                for modifier in modifiers {
                    modifier_usage(modifier)?;
                }
                if !(1..=200).contains(count) {
                    return Err("count must be 1..200".into());
                }
            }
            Self::Button {
                button,
                count,
                interval_ms,
            } => {
                button_usage(button)?;
                if !(1..=200).contains(count) || *interval_ms > 10000 {
                    return Err("Invalid button count or interval_ms".into());
                }
            }
            Self::AppForPid { pid: 0 } => return Err("pid must be positive".into()),
            Self::Pasteboard { action, text } => {
                device_ops::validate_pasteboard(action, text.as_deref())?
            }
            Self::TypeKeys { text, .. } => {
                if text.chars().count() > 2000 {
                    return Err("type_keys text is at most 2000 characters".into());
                }
                for c in text.chars() {
                    char_usage(c)?;
                }
            }
            Self::TypeText { text, .. } if text.len() > 1024 * 1024 => {
                return Err("text exceeds 1 MiB".into());
            }
            Self::EnterPasscode { passcode } if !passcode::valid(passcode) => {
                return Err("passcode must be 4 to 128 printable ASCII characters".into());
            }
            Self::DrawStrokes { strokes } => strokes.validate()?,
            _ => {}
        }
        if let Self::Drag {
            hold_ms,
            end_hold_ms,
            ..
        } = self
        {
            if *hold_ms > 10000 || *end_hold_ms > 10000 {
                return Err("hold_ms and end_hold_ms must not exceed 10000".into());
            }
        }
        if let Self::Pinch {
            x,
            y,
            start_distance,
            end_distance,
            angle,
            ..
        } = self
        {
            pinch_contacts(*x, *y, *start_distance, *angle, true)?;
            pinch_contacts(*x, *y, *end_distance, *angle, true)?;
        }
        Ok(())
    }
}

#[tokio::main]
async fn main() {
    let result = async {
        let args: Vec<String> = std::env::args().collect();
        if args.len() == 2 && args[1] == "--version" {
            println!("poki-native {}", env!("CARGO_PKG_VERSION"));
            std::process::exit(0);
        }
        if args.len() == 2 && args[1] == "--list-usb" {
            return usb_inventory::list_usb(&usb_inventory::socket_path());
        }
        if args.len() == 6 && args[1] == "--pair-host" {
            let port = args[5].parse::<u16>()?;
            return pair_host::pair_host(&args[2], &args[3], &args[4], port).await;
        }
        if args.len() == 6 && args[1] == "--pair-usb" {
            return pair_host::pair_usb(&args[2], &args[3], &args[4], &args[5]).await;
        }
        if args.len() == 4 && args[1] == "--local-server" {
            return remote::serve_local(&args[2], &args[3]).await;
        }
        if args.len() == 4 && args[1] == "--remote-server" {
            return remote::serve_socket(&args[2], &args[3]).await;
        }
        if args.len() == 3 && args[1] == "--rediscover-remote" {
            return remote::rediscover(&args[2]).await;
        }
        if args.len() == 3 && args[1] == "--remote" {
            return remote::serve(&args[2]).await;
        }
        if args.len() != 3 || args[1] != "--udid" {
            return Err("usage: poki-native --udid ID < request.json | --list-usb | --version".into());
        }
        let mut input = String::new();
        std::io::stdin()
            .take(2 * 1024 * 1024)
            .read_to_string(&mut input)?;
        let request: Request = serde_json::from_str(&input)?;
        request.validate()?;
        let limit = if matches!(request, Request::InstallApp { .. }) {
            180
        } else {
            90
        };
        tokio::time::timeout(Duration::from_secs(limit), execute(&args[2], request)).await?
    }
    .await;
    match result {
        Ok(result) => println!("{result}"),
        Err(error) => {
            eprintln!(
                "{}",
                json!({"error": error.to_string(), "screen_change_verified": false})
            );
            std::process::exit(1);
        }
    }
}

fn select_usbmux_device(
    devices: Vec<idevice::usbmuxd::UsbmuxdDevice>,
    udid: &str,
) -> Option<idevice::usbmuxd::UsbmuxdDevice> {
    // Only the cable: usbmuxd's network (Wi-Fi sync) links are never used. A phone present
    // only as a Network entry counts as not connected; wireless use goes through RemotePairing.
    devices
        .into_iter()
        .filter(|device| device.udid == udid)
        .find(|device| matches!(device.connection_type, idevice::usbmuxd::Connection::Usb))
}

#[cfg(test)]
mod request_tests {
    use super::Request;

    #[test]
    fn read_only_requests_never_open_input_media() {
        for op in [
            r#"{"op":"panels"}"#,
            r#"{"op":"display_info"}"#,
            r#"{"op":"device_info"}"#,
            r#"{"op":"list_apps"}"#,
            r#"{"op":"screenshot","path":"x"}"#,
            r#"{"op":"ax_tree"}"#,
            r#"{"op":"app_for_pid","pid":1}"#,
        ] {
            let request: Request = serde_json::from_str(op).unwrap();
            assert!(request.read_only(), "{op}");
            assert!(!request.uses_input_media(), "{op}");
        }
    }

    // A caller's budget for the tree read reaches the reader, kept within 100 ms and the default 20 s.
    #[test]
    fn a_tree_read_takes_the_callers_wait() {
        use std::time::Duration;
        let wait = |line: &str| match serde_json::from_str::<Request>(line).unwrap() {
            Request::AxTree { wait_ms, .. } => super::ax::tree_wait(wait_ms),
            _ => panic!("not a tree read: {line}"),
        };
        assert_eq!(wait(r#"{"op":"ax_tree"}"#), Duration::from_secs(20));
        assert_eq!(wait(r#"{"op":"ax_tree","wait_ms":2500}"#), Duration::from_millis(2500));
        assert_eq!(wait(r#"{"op":"ax_tree","wait_ms":5}"#), Duration::from_millis(100));
        assert_eq!(wait(r#"{"op":"ax_tree","wait_ms":600000}"#), Duration::from_secs(20));
    }
}

#[cfg(test)]
mod usbmux_selection_tests {
    use super::select_usbmux_device;
    use idevice::usbmuxd::{Connection, UsbmuxdDevice};

    fn device(udid: &str, id: u32, connection_type: Connection) -> UsbmuxdDevice {
        UsbmuxdDevice {
            udid: udid.into(),
            device_id: id,
            connection_type,
        }
    }
    fn wifi(udid: &str, id: u32) -> UsbmuxdDevice {
        device(udid, id, Connection::Network("127.0.0.1".parse().unwrap()))
    }

    #[test]
    fn prefers_the_requested_phones_usb_link_in_either_inventory_order() {
        for devices in [
            vec![wifi("target", 1), device("target", 2, Connection::Usb)],
            vec![device("target", 2, Connection::Usb), wifi("target", 1)],
        ] {
            assert_eq!(
                select_usbmux_device(devices, "target").unwrap().device_id,
                2
            );
        }
    }

    #[test]
    fn a_phone_present_only_over_the_network_counts_as_not_connected() {
        assert!(
            select_usbmux_device(vec![wifi("target", 1), wifi("target", 2)], "target").is_none()
        );
        assert!(
            select_usbmux_device(
                vec![device("target", 3, Connection::Unknown("other".into()))],
                "target"
            )
            .is_none()
        );
    }

    #[test]
    fn never_selects_another_phone_or_changes_the_first_usb_match() {
        assert!(
            select_usbmux_device(
                vec![device("other", 1, Connection::Usb), wifi("target", 2)],
                "target"
            )
            .is_none(),
            "the target phone's network-only link is not selected"
        );
        assert!(
            select_usbmux_device(vec![device("other", 1, Connection::Usb)], "target").is_none()
        );
        assert_eq!(
            select_usbmux_device(
                vec![
                    device("target", 2, Connection::Usb),
                    device("target", 3, Connection::Usb)
                ],
                "target"
            )
            .unwrap()
            .device_id,
            2
        );
    }
}

async fn connect_device(
    udid: &str,
) -> Result<(
    idevice::tcp::handle::AdapterHandle,
    RsdHandshake,
    u16,
    idevice::provider::UsbmuxdProvider,
)> {
    let mut mux = UsbmuxdConnection::default().await?;
    let device = select_usbmux_device(mux.get_devices().await?, udid)
        .ok_or(idevice::IdeviceError::DeviceNotFound)?;
    let provider = device.to_provider(UsbmuxdAddr::from_env_var()?, "poki-mcp");
    let proxy = CoreDeviceProxy::connect(&provider).await?;
    let port = proxy.tunnel_info().server_rsd_port;
    let mut adapter = proxy.create_software_tunnel()?.to_async_handle();
    let rsd = RsdHandshake::new(adapter.connect(port).await?).await?;
    Ok((adapter, rsd, port, provider))
}

async fn execute(udid: &str, request: Request) -> Result<Value> {
    if matches!(
        request,
        Request::InstallApp { .. } | Request::UninstallApp { .. }
    ) {
        let result = async {
            let mut mux = UsbmuxdConnection::default().await?;
            let device = select_usbmux_device(mux.get_devices().await?, udid)
                .ok_or(idevice::IdeviceError::DeviceNotFound)?;
            let provider = device.to_provider(UsbmuxdAddr::from_env_var()?, "poki-mcp");
            match request {
                Request::InstallApp {
                    ipa_path,
                    bundle_id,
                    staging_id,
                } => {
                    installation::install(
                        &provider,
                        std::path::Path::new(&ipa_path),
                        &bundle_id,
                        &staging_id,
                    )
                    .await
                }
                Request::UninstallApp { bundle_id } => {
                    installation::uninstall(&provider, &bundle_id).await
                }
                _ => unreachable!(),
            }
        }
        .await;
        return Ok(result.unwrap_or_else(
            |error| json!({"isError":true,"outcome":"not_sent","error":error.to_string()}),
        ));
    }
    let connection = connect_device(udid).await;
    let (mut adapter, mut rsd, _, provider) = match connection {
        Ok(connection) => connection,
        Err(error) if matches!(request, Request::LaunchApp(_)) => return Ok(apps::not_sent(error)),
        Err(error) => return Err(error),
    };
    let launch = matches!(request, Request::LaunchApp(_));
    let mut media = None;
    let hub = std::sync::Arc::new(video::VideoHub::new());
    let result = execute_connected(
        &mut adapter,
        &mut rsd,
        Some(&provider),
        request,
        &mut media,
        &hub,
    )
    .await;
    let closed = close_input(&mut media).await;
    let output = match result {
        Err(error) if launch => apps::not_sent(error),
        result => result?,
    };
    closed?;
    Ok(output)
}

async fn execute_connected(
    adapter: &mut idevice::tcp::handle::AdapterHandle,
    rsd: &mut RsdHandshake,
    provider: Option<&dyn idevice::provider::IdeviceProvider>,
    request: Request,
    media: &mut Option<InputMedia>,
    hub: &std::sync::Arc<video::VideoHub>,
) -> Result<Value> {
    if !request.uses_input_media() {
        // A read does not hold the session: one still running when the hold after the last input
        // ends releases it, unless someone watches the screen through it.
        let max_hold = media
            .as_ref()
            .filter(|m| !m.streaming())
            .map(|m| m.release_at);
        let op = async {
            if let Request::LaunchApp(request) = request {
                return match apps::launch(adapter, rsd, request).await {
                    Err(error) if error.is::<NotSent>() => Err(error),
                    result => Ok(result.unwrap_or_else(apps::not_sent)),
                };
            }
            if let Request::Screenshot { path } = request {
                let display = display::active(adapter, rsd).await?;
                let bytes = if let Some(panel) = display::route(display.as_ref()).capture {
                    let mut capture =
                        idevice::core_device::ScreenCaptureServiceClient::connect_rsd(adapter, rsd)
                            .await?;
                    capture
                        .take_screenshot(Some(panel), idevice::core_device::ImageFormat::Png)
                        .await?
                } else {
                    let mut dvt =
                        idevice::dvt::remote_server::RemoteServerClient::connect_rsd(adapter, rsd)
                            .await?;
                    dvt.read_message(0).await?;
                    let mut screenshot =
                        idevice::dvt::screenshot::ScreenshotClient::new(&mut dvt).await?;
                    screenshot.take_screenshot().await?
                };
                use std::io::Write;
                use std::os::unix::fs::OpenOptionsExt;
                let mut file = std::fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .mode(0o600)
                    .open(path)?;
                file.write_all(&bytes)?;
                return Ok(json!({"saved":true}));
            }
            if matches!(request, Request::DeviceInfo) {
                let mut lockdown =
                    idevice::lockdown::LockdownClient::connect_rsd(adapter, rsd).await?;
                let scale = lockdown
                    .get_value(Some("ScreenScaleFactor"), Some("com.apple.mobile.iTunes"))
                    .await?;
                let properties = ["DeviceName", "ProductType", "ProductVersion"]
                    .into_iter()
                    .filter_map(|key| rsd.properties.get(key).map(|value| (key, value)))
                    .collect::<std::collections::HashMap<_, _>>();
                return Ok(json!({"scale":scale,"properties":properties}));
            }
            if matches!(request, Request::ListApps) {
                return apps::list(adapter, rsd, provider).await;
            }
            if let Request::Configuration { method, value } = request {
                return configuration::execute(adapter, rsd, &method, value).await;
            }
            if let Request::AxTree {
                include_offscreen,
                wait_ms,
            } = request
            {
                return ax::read_tree_with_timeout(
                    adapter,
                    rsd,
                    include_offscreen,
                    ax::tree_wait(wait_ms),
                )
                .await;
            }
            if let Request::AppForPid { pid } = request {
                return apps::app_for_pid(adapter, rsd, pid).await;
            }
            if let Request::Pasteboard { action, text } = request {
                return device_ops::pasteboard(adapter, rsd, &action, text.as_deref()).await;
            }
            if matches!(request, Request::Panels) {
                return Ok(json!({"multiple": display::multiple(adapter, rsd).await}));
            }
            if matches!(request, Request::DisplayInfo) {
                let mut display =
                    idevice::core_device::DisplayServiceClient::connect_rsd(adapter, rsd).await?;
                let info = display.get_media_support_info().await?;
                return Ok(serde_json::to_value(info)?);
            }
            unreachable!()
        };
        tokio::pin!(op);
        return tokio::select! {
            biased;
            res = &mut op => res,
            () = async {
                match max_hold {
                    Some(deadline) => tokio::time::sleep_until(deadline).await,
                    None => std::future::pending::<()>().await,
                }
            } => {
                let _ = close_input(media).await;
                op.await
            }
        };
    }
    if media.is_none() {
        *media = Some(
            InputMedia::connect(adapter, rsd, hub)
                .await
                .map_err(not_sent_error)?,
        );
    }
    tokio::time::sleep_until(media.as_ref().unwrap().ready_at).await;
    trace("input media ready");
    // The device sometimes drops a touch whose connection closes straight after its last report, with no
    // error. The touch connection therefore stays open through the wait that follows the action;
    // NATIVE.md has the counts.
    let mut touch: Option<Touch> = None;
    let action: Result<Value> = async {
        match request {
            Request::DisplayInfo
            | Request::Panels
            | Request::DeviceInfo
            | Request::Screenshot { .. }
            | Request::ListApps
            | Request::InstallApp { .. }
            | Request::UninstallApp { .. }
            | Request::AxTree { .. }
            | Request::AppForPid { .. }
            | Request::Pasteboard { .. }
            | Request::Configuration { .. }
            | Request::LaunchApp(_) => {
                unreachable!()
            }
            Request::Tap { x, y, duration_ms } | Request::LongPress { x, y, duration_ms } => {
                let hid = touch.insert(
                    Touch::connect_rsd(adapter, rsd)
                        .await
                        .map_err(not_sent_error)?,
                );
                held_tap(hid, x, y, duration_ms).await?;
            }
            Request::DoubleTap { x, y, duration_ms } => {
                let hid = touch.insert(
                    Touch::connect_rsd(adapter, rsd)
                        .await
                        .map_err(not_sent_error)?,
                );
                held_tap(hid, x, y, duration_ms).await?;
                tokio::time::sleep(Duration::from_millis(80)).await;
                held_tap(hid, x, y, duration_ms).await?;
            }
            Request::Drag {
                x1,
                y1,
                x2,
                y2,
                duration_ms,
                hold_ms,
                end_hold_ms,
            } => {
                let hid = touch.insert(
                    Touch::connect_rsd(adapter, rsd)
                        .await
                        .map_err(not_sent_error)?,
                );
                Drag {
                    x1,
                    y1,
                    x2,
                    y2,
                    duration_ms,
                    hold_ms,
                    end_hold_ms,
                }
                .send(hid)
                .await?;
            }
            Request::Pinch {
                x,
                y,
                start_distance,
                end_distance,
                angle,
                duration_ms,
            } => {
                let hid = touch.insert(
                    Touch::connect_rsd(adapter, rsd)
                        .await
                        .map_err(not_sent_error)?,
                );
                Pinch {
                    x,
                    y,
                    start_distance,
                    end_distance,
                    angle,
                    duration_ms,
                }
                .send(hid)
                .await?;
            }
            Request::DrawStrokes { strokes } => {
                let hid = touch.insert(
                    Touch::connect_rsd(adapter, rsd)
                        .await
                        .map_err(not_sent_error)?,
                );
                let begun = std::time::Instant::now();
                strokes.send(hid).await?;
                return Ok(json!({
                    "sent": true,
                    "screen_change_verified": false,
                    "strokes": strokes.0.len(),
                    "elapsed_ms": begun.elapsed().as_millis() as u64,
                }));
            }
            Request::Key {
                key,
                modifiers,
                count,
            } => {
                let mut keyboard = Keyboard::connect(adapter, rsd).await?;
                let usages = modifiers
                    .iter()
                    .map(|m| modifier_usage(m))
                    .collect::<Result<Vec<_>>>()?;
                let outcome: Result<()> = async {
                    for _ in 0..count {
                        chord(&mut keyboard, key_usage(&key)?, &usages).await?;
                    }
                    Ok(())
                }
                .await;
                let cleanup = keyboard.close().await;
                outcome?;
                cleanup?;
            }
            Request::Button {
                button,
                count,
                interval_ms,
            } => {
                let mut keyboard = Indigo::connect_rsd(adapter, rsd)
                    .await
                    .map_err(not_sent_error)?;
                let (code, duration) = button_usage(&button)?;
                for index in 0..count {
                    if index > 0 {
                        tokio::time::sleep(Duration::from_millis(interval_ms)).await;
                    }
                    keyboard.send_button(0x0c, code, ButtonState::Down).await?;
                    tokio::time::sleep(Duration::from_millis(duration)).await;
                    keyboard.send_button(0x0c, code, ButtonState::Up).await?;
                }
            }
            // Boxed: this branch's futures (two tree reads, a keyboard session) would otherwise
            // grow the whole dispatch future past what a small test thread's stack can poll.
            Request::EnterPasscode { passcode } => return Box::pin(enter_passcode(adapter, rsd, &passcode)).await,
            Request::TypeKeys { text, clear } => {
                let mut keyboard = Keyboard::connect(adapter, rsd).await?;
                let outcome = type_keys(&mut keyboard, &text, clear).await;
                let cleanup = keyboard.close().await;
                outcome?;
                cleanup?;
            }
            Request::TypeText {
                text,
                clear,
                submit,
                target,
            } => {
                let mut keyboard = Keyboard::connect(adapter, rsd).await?;
                let outcome = pasteboard::paste_text(
                    adapter,
                    rsd,
                    &mut keyboard,
                    &text,
                    clear,
                    submit,
                    target.as_ref(),
                )
                .await;
                let cleanup = keyboard.close().await;
                let result = outcome?;
                cleanup?;
                return Ok(result);
            }
        }
        Ok(json!({"sent":true,"screen_change_verified":false}))
    }
    .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    drop(touch);
    if action
        .as_ref()
        .is_ok_and(|value| value["outcome"] != "not_sent" && value["sent"] != false)
        && let Some(media) = media.as_mut()
    {
        media.release_at = tokio::time::Instant::now() + remote::INPUT_MEDIA_HOLD;
    }
    action
}

async fn held_tap(hid: &mut Touch, x: u16, y: u16, ms: u64) -> Result<()> {
    hid.send_touchscreen(TOUCHSCREEN_STATE_CONTACT, x, y, None)
        .await?;
    tokio::time::sleep(Duration::from_millis(ms)).await;
    hid.send_touchscreen(TOUCHSCREEN_STATE_RELEASE, x, y, None)
        .await?;
    Ok(())
}

fn modifier_usage(name: &str) -> Result<u64> {
    Ok(match name.to_ascii_lowercase().as_str() {
        "command" | "cmd" | "meta" => 0xe3,
        "control" | "ctrl" => 0xe0,
        "option" | "alt" => 0xe2,
        "shift" => 0xe1,
        _ => return Err(format!("Unknown modifier: {name}").into()),
    })
}

fn key_usage(name: &str) -> Result<u64> {
    let name = name.to_ascii_lowercase();
    Ok(match name.as_str() {
        "return" | "enter" => 0x28,
        "escape" | "esc" => 0x29,
        "backspace" | "delete" => 0x2a,
        "tab" => 0x2b,
        "space" => 0x2c,
        "forward_delete" => 0x4c,
        "right" | "arrowright" => 0x4f,
        "left" | "arrowleft" => 0x50,
        "down" | "arrowdown" => 0x51,
        "up" | "arrowup" => 0x52,
        "home" => 0x4a,
        "end" => 0x4d,
        "pageup" | "page_up" => 0x4b,
        "pagedown" | "page_down" => 0x4e,
        "capslock" | "caps_lock" => 0x39,
        "0" => 0x27,
        name if name.len() == 1 && name.as_bytes()[0].is_ascii_lowercase() => {
            4 + (name.as_bytes()[0] - b'a') as u64
        }
        name if name.len() == 1 && matches!(name.as_bytes()[0], b'1'..=b'9') => {
            0x1e + (name.as_bytes()[0] - b'1') as u64
        }
        name if name.starts_with('f')
            && name[1..]
                .parse::<u64>()
                .is_ok_and(|v| (1..=12).contains(&v)) =>
        {
            0x39 + name[1..].parse::<u64>()?
        }
        name if name.starts_with("0x") => {
            let usage = u64::from_str_radix(&name[2..], 16)?;
            if usage > 0xff {
                return Err("HID keyboard usage exceeds 255".into());
            }
            usage
        }
        _ => return Err(format!("Unknown keyboard key: {name}").into()),
    })
}

/// The US-layout key, and whether it takes shift, that types one character.
fn char_usage(c: char) -> Result<(u64, bool)> {
    Ok(match c {
        'a'..='z' => (4 + (c as u64 - 'a' as u64), false),
        'A'..='Z' => (4 + (c as u64 - 'A' as u64), true),
        '1'..='9' => (0x1e + (c as u64 - '1' as u64), false),
        '0' => (0x27, false),
        '\n' => (0x28, false),
        '\t' => (0x2b, false),
        ' ' => (0x2c, false),
        '!' => (0x1e, true),
        '@' => (0x1f, true),
        '#' => (0x20, true),
        '$' => (0x21, true),
        '%' => (0x22, true),
        '^' => (0x23, true),
        '&' => (0x24, true),
        '*' => (0x25, true),
        '(' => (0x26, true),
        ')' => (0x27, true),
        '-' => (0x2d, false),
        '_' => (0x2d, true),
        '=' => (0x2e, false),
        '+' => (0x2e, true),
        '[' => (0x2f, false),
        '{' => (0x2f, true),
        ']' => (0x30, false),
        '}' => (0x30, true),
        '\\' => (0x31, false),
        '|' => (0x31, true),
        ';' => (0x33, false),
        ':' => (0x33, true),
        '\'' => (0x34, false),
        '"' => (0x34, true),
        '`' => (0x35, false),
        '~' => (0x35, true),
        ',' => (0x36, false),
        '<' => (0x36, true),
        '.' => (0x37, false),
        '>' => (0x37, true),
        '/' => (0x38, false),
        '?' => (0x38, true),
        _ => return Err(format!("type_keys cannot type {c:?}; use type_text").into()),
    })
}

/// Presses the keys for `text` back to back on one keyboard session (POKI_TYPE_KEY_MS between
/// reports, default 12), after Command-A and Delete when `clear` is set. No settle per character.
async fn type_keys(keyboard: &mut Keyboard, text: &str, clear: bool) -> Result<()> {
    if clear {
        chord(keyboard, 0x04, &[0xe3]).await?;
        chord(keyboard, 0x2a, &[]).await?;
    }
    let gap = hid_wait("POKI_TYPE_KEY_MS", 12);
    let shift = KeyboardUsage::new(0xe1)?;
    let result: Result<()> = async {
        for c in text.chars() {
            let (usage, shifted) = char_usage(c)?;
            let key = KeyboardUsage::new(usage as u16)?;
            if shifted {
                keyboard
                    .hid
                    .main_keyboard_key_down(&mut keyboard.service, shift)
                    .await?;
            }
            keyboard
                .hid
                .main_keyboard_key_down(&mut keyboard.service, key)
                .await?;
            tokio::time::sleep(gap).await;
            keyboard
                .hid
                .main_keyboard_key_up(&mut keyboard.service, key)
                .await?;
            if shifted {
                keyboard
                    .hid
                    .main_keyboard_key_up(&mut keyboard.service, shift)
                    .await?;
            }
            tokio::time::sleep(gap).await;
        }
        Ok(())
    }
    .await;
    let release_error = keyboard
        .hid
        .set_main_keyboard_usages(&mut keyboard.service, [])
        .await
        .err();
    result?;
    if let Some(error) = release_error {
        return Err(error.into());
    }
    Ok(())
}

/// Types a passcode on the lock screen, one key at a time with a settle per character: a missed
/// digit is a wrong attempt, and there are at most a handful of them. No Return here: whether one
/// follows depends on the passcode's shape and on the screen staying put, decided by the caller.
async fn type_passcode(keyboard: &mut Keyboard, passcode: &str) -> Result<()> {
    let gap = hid_wait("POKI_PASSCODE_KEY_MS", 120);
    let shift = KeyboardUsage::new(0xe1)?;
    let result: Result<()> = async {
        for c in passcode.chars() {
            let (usage, shifted) = char_usage(c)?;
            let key = KeyboardUsage::new(usage as u16)?;
            if shifted {
                keyboard
                    .hid
                    .main_keyboard_key_down(&mut keyboard.service, shift)
                    .await?;
            }
            keyboard
                .hid
                .main_keyboard_key_down(&mut keyboard.service, key)
                .await?;
            tokio::time::sleep(Duration::from_millis(60)).await;
            keyboard
                .hid
                .main_keyboard_key_up(&mut keyboard.service, key)
                .await?;
            if shifted {
                keyboard
                    .hid
                    .main_keyboard_key_up(&mut keyboard.service, shift)
                    .await?;
            }
            tokio::time::sleep(gap).await;
        }
        Ok(())
    }
    .await;
    let release_error = keyboard
        .hid
        .set_main_keyboard_usages(&mut keyboard.service, [])
        .await
        .err();
    result?;
    if let Some(error) = release_error {
        return Err(error.into());
    }
    Ok(())
}

/// The phone as passcode::enter uses it: tree reads, and the HID keyboard once typing starts.
struct LockScreen<'a> {
    adapter: &'a mut idevice::tcp::handle::AdapterHandle,
    rsd: &'a mut RsdHandshake,
    keyboard: Option<Keyboard>,
}

impl passcode::Phone for LockScreen<'_> {
    async fn read_tree(&mut self) -> Option<Value> {
        ax::read_tree_with_timeout(self.adapter, self.rsd, false, Duration::from_secs(8))
            .await
            .ok()
    }
    async fn app_for_pid(&mut self, pid: u32) -> Option<Value> {
        tokio::time::timeout(
            Duration::from_secs(8),
            apps::app_for_pid(self.adapter, self.rsd, pid),
        )
        .await
        .ok()?
        .ok()
    }
    async fn type_passcode(&mut self, passcode: &str) -> Result<()> {
        if self.keyboard.is_none() {
            self.keyboard = Some(Keyboard::connect(self.adapter, self.rsd).await?);
        }
        type_passcode(self.keyboard.as_mut().unwrap(), passcode).await
    }
    async fn press_return(&mut self) -> Result<()> {
        let keyboard = self.keyboard.as_mut().ok_or("the keyboard is not connected")?;
        chord(keyboard, 0x28, &[]).await
    }
}

/// Types the saved passcode into the lock screen's passcode entry the agent brought up, only once
/// that entry is confirmed in front: anywhere else the characters would land in a visible field.
async fn enter_passcode(
    adapter: &mut idevice::tcp::handle::AdapterHandle,
    rsd: &mut RsdHandshake,
    passcode: &str,
) -> Result<Value> {
    let baseline = lock_state::before(&mut lock_state::Device { adapter, rsd }).await;
    let mut phone = LockScreen {
        adapter,
        rsd,
        keyboard: None,
    };
    let outcome = passcode::enter(&mut phone, passcode).await;
    let cleanup = match phone.keyboard.as_mut() {
        Some(keyboard) => keyboard.close().await,
        None => Ok(()),
    };
    let typed = match outcome {
        Ok(typed) => typed,
        Err(passcode::Failure::Refused(why)) => {
            return Err(not_sent_error(passcode::Refusal(why)));
        }
        Err(passcode::Failure::Failed(error)) => return Err(error),
    };
    // Keyboard removal happens after the input receipt. Its failure cannot undo the keystrokes.
    if cleanup.is_err() {
        trace("passcode keyboard cleanup failed");
    }
    let unlocked = lock_state::verified(&mut lock_state::Device { adapter, rsd }, baseline).await;
    let return_pressed = typed.return_pressed;
    let instruction = if unlocked {
        "The device no longer requires its passcode. It is unlocked. Do not automatically retry."
    } else if typed.needs_return && !return_pressed {
        "The passcode was typed. Return was skipped because the lock screen was no longer confirmed in front. Unlock status is unknown. Do not automatically retry."
    } else {
        "The passcode was typed on the lock screen. Unlock status is unknown. Do not automatically retry."
    };
    Ok(json!({
        "sent": true,
        "return_pressed": return_pressed,
        "screen_change_verified": false,
        "unlock_verified": unlocked,
        "unlock_status": if unlocked { "unlocked" } else { "unknown" },
        "instruction": instruction
    }))
}

/// A wait between HID reports, from an environment variable (0..10000 ms) or the default.
fn hid_wait(name: &str, default_ms: u64) -> Duration {
    Duration::from_millis(
        std::env::var(name)
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .filter(|ms| *ms <= 10000)
            .unwrap_or(default_ms),
    )
}

fn button_usage(name: &str) -> Result<(u64, u64)> {
    Ok(match name.replace('_', "-").as_str() {
        "home" => (0x40, 80),
        "power" | "lock" | "sleep" => (0x30, 200),
        "volume-up" => (0xe9, 80),
        "volume-down" => (0xea, 80),
        "mute" => (0xe2, 80),
        "siri" => (0xcf, 1200),
        "keyboard" => (0xb8, 80),
        _ => return Err(format!("Unknown hardware button: {name}").into()),
    })
}

async fn chord(keyboard: &mut Keyboard, key: u64, modifiers: &[u64]) -> Result<()> {
    let pressed = modifiers
        .iter()
        .map(|&v| KeyboardUsage::new(v as u16))
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let key = KeyboardUsage::new(key as u16)?;
    let result: Result<()> = async {
        for usage in &pressed {
            keyboard
                .hid
                .main_keyboard_key_down(&mut keyboard.service, *usage)
                .await?;
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        keyboard
            .hid
            .main_keyboard_key_down(&mut keyboard.service, key)
            .await?;
        tokio::time::sleep(Duration::from_millis(50)).await;
        keyboard
            .hid
            .main_keyboard_key_up(&mut keyboard.service, key)
            .await?;
        tokio::time::sleep(Duration::from_millis(50)).await;
        Ok(())
    }
    .await;
    let release_error = keyboard
        .hid
        .set_main_keyboard_usages(&mut keyboard.service, [])
        .await
        .err();
    result?;
    if let Some(error) = release_error {
        return Err(error.into());
    }
    tokio::time::sleep(Duration::from_millis(50)).await;
    Ok(())
}
