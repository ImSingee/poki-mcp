//! usbmuxd's public device inventory, read without opening pairing records: `poki-native --list-usb`.
//!
//! Prints `{"usbmuxd":true,"devices":[{"id":…,"connection":"USB"}]}`. Only cable connections are
//! listed: usbmuxd's network (Wi-Fi sync) entries are never used, because a phone without a cable is
//! reached through Poki's own RemotePairing. usbmuxd missing or not running is not an inventory
//! failure (a host that reaches its phones only over RemotePairing has none): it prints
//! `{"usbmuxd":false,"devices":[]}`. Any other failure is an error.

use plist::{Dictionary, Value as Plist};
use serde_json::{Value, json};
use std::io::{ErrorKind, Read, Write};
use std::os::unix::net::UnixStream;
use std::time::Duration;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

const DEFAULT_SOCKET: &str = "/var/run/usbmuxd";
const MAX_RESPONSE: usize = 8 * 1024 * 1024;

pub fn socket_path() -> String {
    std::env::var("POKI_USBMUXD_SOCKET").unwrap_or_else(|_| DEFAULT_SOCKET.into())
}

pub fn list_usb(path: &str) -> Result<Value> {
    let mut connection = match UnixStream::connect(path) {
        Ok(connection) => connection,
        Err(error)
            if matches!(
                error.kind(),
                ErrorKind::NotFound | ErrorKind::ConnectionRefused
            ) =>
        {
            return Ok(json!({ "usbmuxd": false, "devices": [] }));
        }
        Err(error) => return Err(format!("Cannot connect to usbmuxd at {path}: {error}").into()),
    };
    connection.set_read_timeout(Some(Duration::from_secs(5)))?;
    connection.set_write_timeout(Some(Duration::from_secs(5)))?;
    let mut request = Dictionary::new();
    request.insert("MessageType".into(), "ListDevices".into());
    request.insert("ClientVersionString".into(), "poki-mcp".into());
    request.insert("ProgName".into(), "poki-mcp".into());
    request.insert("kLibUSBMuxVersion".into(), 3.into());
    let mut body = Vec::new();
    Plist::Dictionary(request).to_writer_xml(&mut body)?;
    let mut message = Vec::with_capacity(body.len() + 16);
    for field in [body.len() as u32 + 16, 1, 8, 1] {
        message.extend_from_slice(&field.to_le_bytes());
    }
    message.extend_from_slice(&body);
    connection.write_all(&message)?;

    let mut header = [0u8; 16];
    receive(&mut connection, &mut header)?;
    let length = u32::from_le_bytes(header[0..4].try_into()?) as usize;
    if !(16..=MAX_RESPONSE).contains(&length) {
        return Err("Invalid usbmuxd response size".into());
    }
    let mut response = vec![0u8; length - 16];
    receive(&mut connection, &mut response)?;
    Ok(
        json!({ "usbmuxd": true, "devices": usb_devices(&Plist::from_reader(std::io::Cursor::new(response))?)? }),
    )
}

fn receive(connection: &mut UnixStream, buffer: &mut [u8]) -> Result<()> {
    connection
        .read_exact(buffer)
        .map_err(|error| -> Box<dyn std::error::Error + Send + Sync> {
            if error.kind() == ErrorKind::UnexpectedEof {
                "usbmuxd closed before completing its response".into()
            } else {
                format!("usbmuxd did not answer ListDevices: {error}").into()
            }
        })
}

fn usb_devices(response: &Plist) -> Result<Vec<Value>> {
    let response = response
        .as_dictionary()
        .ok_or("usbmuxd answered with a non-dictionary plist")?;
    if response
        .get("Number")
        .and_then(Plist::as_signed_integer)
        .unwrap_or(0)
        != 0
    {
        return Err("usbmuxd rejected ListDevices".into());
    }
    let mut devices = Vec::new();
    for device in response
        .get("DeviceList")
        .and_then(Plist::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default()
    {
        let Some(properties) = device
            .as_dictionary()
            .and_then(|device| device.get("Properties"))
            .and_then(Plist::as_dictionary)
        else {
            continue;
        };
        if properties.get("ConnectionType").and_then(Plist::as_string) != Some("USB") {
            continue;
        }
        let Some(id) = properties.get("SerialNumber").and_then(Plist::as_string) else {
            continue;
        };
        devices.push(json!({ "id": id, "connection": "USB" }));
    }
    Ok(devices)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn device(id: &str, connection: &str) -> Plist {
        let mut properties = Dictionary::new();
        properties.insert("SerialNumber".into(), id.into());
        properties.insert("ConnectionType".into(), connection.into());
        let mut device = Dictionary::new();
        device.insert("DeviceID".into(), 1.into());
        device.insert("Properties".into(), Plist::Dictionary(properties));
        Plist::Dictionary(device)
    }

    fn response(devices: Vec<Plist>) -> Plist {
        let mut response = Dictionary::new();
        response.insert("DeviceList".into(), Plist::Array(devices));
        Plist::Dictionary(response)
    }

    #[test]
    fn only_cable_connections_are_listed() {
        let listed = usb_devices(&response(vec![
            device("a", "Network"),
            device("a", "USB"),
            device("b", "USB"),
        ]))
        .unwrap();
        assert_eq!(
            listed,
            vec![
                json!({"id": "a", "connection": "USB"}),
                json!({"id": "b", "connection": "USB"})
            ]
        );
    }

    #[test]
    fn a_rejected_request_is_an_error() {
        let mut rejected = Dictionary::new();
        rejected.insert("Number".into(), 2.into());
        assert!(usb_devices(&Plist::Dictionary(rejected)).is_err());
    }

    #[test]
    fn a_missing_socket_is_no_usbmuxd() {
        let listed = list_usb("/nonexistent-poki-usbmuxd-socket").unwrap();
        assert_eq!(listed, json!({"usbmuxd": false, "devices": []}));
    }
}
