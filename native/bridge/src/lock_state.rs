//! Read-only verification around one passcode attempt. Compare two readings from the same
//! service. A phone can omit the service or report a constant value, even while showing apps.
use idevice::{
    RsdService, core_device::CoreDeviceServiceClient, lockdown::LockdownClient, rsd::RsdHandshake,
    tcp::handle::AdapterHandle,
};
use std::time::Duration;
use tokio::time::{sleep, timeout};

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Source {
    CoreDevice,
    Lockdown,
}

pub trait Reader {
    async fn required(&mut self, source: Source) -> Option<bool>;
}

pub struct Device<'a> {
    pub adapter: &'a mut AdapterHandle,
    pub rsd: &'a mut RsdHandshake,
}

impl Reader for Device<'_> {
    async fn required(&mut self, source: Source) -> Option<bool> {
        match source {
            Source::CoreDevice => {
                let port = self
                    .rsd
                    .services
                    .get("com.apple.coredevice.deviceinfo")?
                    .port;
                let mut service =
                    CoreDeviceServiceClient::new(self.adapter.connect(port).await.ok()?)
                        .await
                        .ok()?;
                let output = service
                    .invoke("com.apple.coredevice.feature.getlockstate", None)
                    .await
                    .ok()?;
                output
                    .as_dictionary()?
                    .get("passcodeRequired")?
                    .as_boolean()
            }
            Source::Lockdown => {
                let mut service = LockdownClient::connect_rsd(self.adapter, self.rsd)
                    .await
                    .ok()?;
                service
                    .get_value(Some("PasswordProtected"), None)
                    .await
                    .ok()?
                    .as_boolean()
            }
        }
    }
}

// Sample before the native passcode-entry guard, so even a slow query cannot let that guard age.
pub async fn before(reader: &mut impl Reader) -> Option<Source> {
    for source in [Source::CoreDevice, Source::Lockdown] {
        if let Ok(Some(required)) = timeout(Duration::from_secs(1), reader.required(source)).await {
            return required.then_some(source);
        }
    }
    None
}

pub async fn verified(reader: &mut impl Reader, before: Option<Source>) -> bool {
    let Some(source) = before else { return false };
    timeout(Duration::from_secs(3), async {
        loop {
            match reader.required(source).await {
                Some(false) => return true,
                Some(true) => sleep(Duration::from_millis(350)).await,
                None => return false,
            }
        }
    })
    .await
    .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use Source::{CoreDevice, Lockdown};
    use std::collections::VecDeque;

    struct Samples(VecDeque<(Source, Option<bool>)>);
    impl Reader for Samples {
        async fn required(&mut self, source: Source) -> Option<bool> {
            let (expected, value) = self.0.pop_front()?;
            assert_eq!(expected, source);
            value
        }
    }

    #[tokio::test(start_paused = true)]
    async fn confirms_only_a_required_to_not_required_transition_on_the_same_service() {
        for (samples, expected) in [
            (
                vec![
                    (CoreDevice, Some(true)),
                    (CoreDevice, Some(true)),
                    (CoreDevice, Some(false)),
                ],
                true,
            ),
            (
                vec![
                    (CoreDevice, None),
                    (Lockdown, Some(true)),
                    (Lockdown, Some(false)),
                ],
                true,
            ),
            (vec![(CoreDevice, Some(false))], false),
            (vec![(CoreDevice, None), (Lockdown, None)], false),
            (vec![(CoreDevice, Some(true)), (CoreDevice, None)], false),
        ] {
            let mut reader = Samples(samples.into());
            let baseline = before(&mut reader).await;
            assert_eq!(verified(&mut reader, baseline).await, expected);
            assert!(reader.0.is_empty());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_phone_still_requiring_a_passcode_times_out_with_an_unknown_outcome() {
        let mut reader = Samples(vec![(CoreDevice, Some(true)); 32].into());
        let baseline = before(&mut reader).await;
        assert!(!verified(&mut reader, baseline).await);
        assert!(!reader.0.is_empty());
    }
}
