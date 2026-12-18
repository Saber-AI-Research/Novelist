//! System sleep, DarkWake, and display power state tracking.
//!
//! On macOS, a laptop with its lid closed wakes periodically into DarkWake
//! ("Power Nap" / maintenance wake) with the display asleep and Wi-Fi/DNS
//! unavailable, while WKWebView timers keep ticking as `visible` and
//! `navigator.onLine` stays `true`. Observing `NSWorkspace` sleep/wake and
//! screen-sleep/wake notifications gated by `CGDisplayIsAsleep` allows the
//! frontend sync scheduler to pause network requests across Sleep and DarkWake
//! and wait briefly for Wi-Fi/DNS to settle after a real wake.

#[cfg_attr(
    not(all(target_os = "macos", not(feature = "e2e-testing"))),
    allow(dead_code)
)]
pub const SYSTEM_POWER_STATE_EVENT: &str = "system-power-state";

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
pub struct SystemPowerState {
    pub suspended: bool,
}

/// Pure state machine tracking system sleep and display-sleep transitions.
#[cfg_attr(
    not(all(target_os = "macos", not(feature = "e2e-testing"))),
    allow(dead_code)
)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PowerTracker {
    system_sleeping: bool,
    displays_asleep: bool,
    sleep_generation: u64,
}

#[cfg_attr(
    not(all(target_os = "macos", not(feature = "e2e-testing"))),
    allow(dead_code)
)]
impl PowerTracker {
    pub(crate) fn new(displays_asleep: bool) -> Self {
        Self {
            system_sleeping: false,
            displays_asleep,
            sleep_generation: 0,
        }
    }

    pub(crate) fn is_suspended(&self) -> bool {
        self.system_sleeping || self.displays_asleep
    }

    /// Record `NSWorkspaceWillSleepNotification`. Returns `(changed_suspended, generation)`.
    pub(crate) fn on_will_sleep(&mut self) -> (Option<bool>, u64) {
        let prev = self.is_suspended();
        self.sleep_generation = self.sleep_generation.wrapping_add(1);
        self.system_sleeping = true;
        let next = self.is_suspended();
        ((next != prev).then_some(next), self.sleep_generation)
    }

    /// Record `NSWorkspaceDidWakeNotification`. During macOS DarkWake, displays
    /// remain asleep so `is_suspended()` stays `true` and no wake is emitted.
    pub(crate) fn on_did_wake(&mut self, displays_asleep: bool) -> Option<bool> {
        let prev = self.is_suspended();
        self.system_sleeping = false;
        self.displays_asleep = displays_asleep;
        let next = self.is_suspended();
        (next != prev).then_some(next)
    }

    /// Record `NSWorkspaceScreensDidSleepNotification`.
    pub(crate) fn on_screens_did_sleep(&mut self) -> Option<bool> {
        let prev = self.is_suspended();
        self.displays_asleep = true;
        let next = self.is_suspended();
        (next != prev).then_some(next)
    }

    /// Record `NSWorkspaceScreensDidWakeNotification`.
    pub(crate) fn on_screens_did_wake(&mut self) -> Option<bool> {
        let prev = self.is_suspended();
        self.system_sleeping = false;
        self.displays_asleep = false;
        let next = self.is_suspended();
        (next != prev).then_some(next)
    }

    /// Re-query displays after `DidWake` (covers external displays that power on slightly later).
    pub(crate) fn refresh_displays(&mut self, displays_asleep: bool) -> Option<bool> {
        if self.system_sleeping {
            return None;
        }
        let prev = self.is_suspended();
        self.displays_asleep = displays_asleep;
        let next = self.is_suspended();
        (next != prev).then_some(next)
    }

    /// Recover if `WillSleep` was delivered without a matching `DidWake` (aborted sleep).
    pub(crate) fn on_aborted_sleep_check(
        &mut self,
        generation: u64,
        displays_asleep: bool,
    ) -> Option<bool> {
        if self.system_sleeping && self.sleep_generation == generation && !displays_asleep {
            let prev = self.is_suspended();
            self.system_sleeping = false;
            self.displays_asleep = false;
            let next = self.is_suspended();
            (next != prev).then_some(next)
        } else {
            None
        }
    }
}

/// Return whether the host system or its displays are currently asleep/suspended.
#[tauri::command]
pub fn get_system_power_state() -> SystemPowerState {
    platform::current_power_state()
}

/// Register the OS sleep/wake observer once on app setup.
pub fn install_observer(app: tauri::AppHandle) {
    platform::install_observer(app);
}

#[cfg(all(target_os = "macos", not(feature = "e2e-testing")))]
mod platform {
    use std::sync::{Mutex, OnceLock};
    use std::time::Duration;

    use objc::declare::ClassDecl;
    use objc::runtime::{Class, Object, Sel};
    use objc::{class, msg_send, sel, sel_impl};
    use tauri::Emitter;

    use super::{PowerTracker, SystemPowerState, SYSTEM_POWER_STATE_EVENT};

    const MAX_ONLINE_DISPLAYS: usize = 32;
    const ABORTED_SLEEP_CHECK_DELAY: Duration = Duration::from_secs(10);
    const WAKE_DISPLAY_RECHECK_DELAY: Duration = Duration::from_millis(500);

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGGetOnlineDisplayList(
            max_displays: u32,
            online_displays: *mut u32,
            display_count: *mut u32,
        ) -> i32;
        fn CGDisplayIsAsleep(display: u32) -> i32;
    }

    #[link(name = "AppKit", kind = "framework")]
    extern "C" {
        static NSWorkspaceWillSleepNotification: *mut Object;
        static NSWorkspaceDidWakeNotification: *mut Object;
        static NSWorkspaceScreensDidSleepNotification: *mut Object;
        static NSWorkspaceScreensDidWakeNotification: *mut Object;
    }

    struct PowerRuntime {
        app: tauri::AppHandle,
        tracker: Mutex<PowerTracker>,
    }

    static RUNTIME: OnceLock<PowerRuntime> = OnceLock::new();
    static OBSERVER_CLASS: OnceLock<usize> = OnceLock::new();
    static OBSERVER_INSTANCE: OnceLock<usize> = OnceLock::new();

    pub(super) fn are_all_online_displays_asleep() -> bool {
        let mut ids = [0u32; MAX_ONLINE_DISPLAYS];
        let mut count = 0u32;
        let rc = unsafe {
            CGGetOnlineDisplayList(MAX_ONLINE_DISPLAYS as u32, ids.as_mut_ptr(), &mut count)
        };
        if rc != 0 || count == 0 {
            return false;
        }
        let n = (count as usize).min(ids.len());
        ids[..n]
            .iter()
            .all(|&id| unsafe { CGDisplayIsAsleep(id) != 0 })
    }

    fn emit_if_changed(runtime: &PowerRuntime, changed: Option<bool>) {
        if let Some(suspended) = changed {
            let _ = runtime
                .app
                .emit(SYSTEM_POWER_STATE_EVENT, SystemPowerState { suspended });
        }
    }

    extern "C" fn on_will_sleep(_this: &Object, _cmd: Sel, _note: *mut Object) {
        let Some(runtime) = RUNTIME.get() else {
            return;
        };
        let (changed, generation) = {
            let mut tracker = runtime.tracker.lock().unwrap_or_else(|e| e.into_inner());
            tracker.on_will_sleep()
        };
        emit_if_changed(runtime, changed);
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(ABORTED_SLEEP_CHECK_DELAY).await;
            let Some(runtime) = RUNTIME.get() else {
                return;
            };
            let asleep = are_all_online_displays_asleep();
            let changed = {
                let mut tracker = runtime.tracker.lock().unwrap_or_else(|e| e.into_inner());
                tracker.on_aborted_sleep_check(generation, asleep)
            };
            emit_if_changed(runtime, changed);
        });
    }

    extern "C" fn on_did_wake(_this: &Object, _cmd: Sel, _note: *mut Object) {
        let Some(runtime) = RUNTIME.get() else {
            return;
        };
        let asleep = are_all_online_displays_asleep();
        let changed = {
            let mut tracker = runtime.tracker.lock().unwrap_or_else(|e| e.into_inner());
            tracker.on_did_wake(asleep)
        };
        emit_if_changed(runtime, changed);
        if asleep {
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(WAKE_DISPLAY_RECHECK_DELAY).await;
                let Some(runtime) = RUNTIME.get() else {
                    return;
                };
                let asleep_now = are_all_online_displays_asleep();
                let changed = {
                    let mut tracker = runtime.tracker.lock().unwrap_or_else(|e| e.into_inner());
                    tracker.refresh_displays(asleep_now)
                };
                emit_if_changed(runtime, changed);
            });
        }
    }

    extern "C" fn on_screens_did_sleep(_this: &Object, _cmd: Sel, _note: *mut Object) {
        let Some(runtime) = RUNTIME.get() else {
            return;
        };
        let changed = {
            let mut tracker = runtime.tracker.lock().unwrap_or_else(|e| e.into_inner());
            tracker.on_screens_did_sleep()
        };
        emit_if_changed(runtime, changed);
    }

    extern "C" fn on_screens_did_wake(_this: &Object, _cmd: Sel, _note: *mut Object) {
        let Some(runtime) = RUNTIME.get() else {
            return;
        };
        let changed = {
            let mut tracker = runtime.tracker.lock().unwrap_or_else(|e| e.into_inner());
            tracker.on_screens_did_wake()
        };
        emit_if_changed(runtime, changed);
    }

    fn observer_class() -> Option<&'static Class> {
        if let Some(&addr) = OBSERVER_CLASS.get() {
            return Some(unsafe { &*(addr as *const Class) });
        }
        if let Some(existing) = Class::get("NovelistPowerObserver") {
            let stored = *OBSERVER_CLASS.get_or_init(|| existing as *const Class as usize);
            return Some(unsafe { &*(stored as *const Class) });
        }
        let superclass = class!(NSObject);
        let mut decl = ClassDecl::new("NovelistPowerObserver", superclass)?;
        unsafe {
            decl.add_method(
                sel!(onWillSleep:),
                on_will_sleep as extern "C" fn(&Object, Sel, *mut Object),
            );
            decl.add_method(
                sel!(onDidWake:),
                on_did_wake as extern "C" fn(&Object, Sel, *mut Object),
            );
            decl.add_method(
                sel!(onScreensDidSleep:),
                on_screens_did_sleep as extern "C" fn(&Object, Sel, *mut Object),
            );
            decl.add_method(
                sel!(onScreensDidWake:),
                on_screens_did_wake as extern "C" fn(&Object, Sel, *mut Object),
            );
        }
        let cls = decl.register();
        let stored = *OBSERVER_CLASS.get_or_init(|| cls as *const Class as usize);
        Some(unsafe { &*(stored as *const Class) })
    }

    pub(super) fn install_observer(app: tauri::AppHandle) {
        if RUNTIME
            .set(PowerRuntime {
                app,
                tracker: Mutex::new(PowerTracker::new(are_all_online_displays_asleep())),
            })
            .is_err()
        {
            return;
        }
        let Some(cls) = observer_class() else {
            return;
        };
        unsafe {
            let workspace: *mut Object = msg_send![class!(NSWorkspace), sharedWorkspace];
            if workspace.is_null() {
                return;
            }
            let center: *mut Object = msg_send![workspace, notificationCenter];
            if center.is_null() {
                return;
            }
            let observer: *mut Object = msg_send![cls, new];
            if observer.is_null() {
                return;
            }
            // NSNotificationCenter does not retain legacy observers; keep alive for process lifetime.
            let _ = OBSERVER_INSTANCE.set(observer as usize);
            let nil: *mut Object = std::ptr::null_mut();
            let notifications = [
                (NSWorkspaceWillSleepNotification, sel!(onWillSleep:)),
                (NSWorkspaceDidWakeNotification, sel!(onDidWake:)),
                (
                    NSWorkspaceScreensDidSleepNotification,
                    sel!(onScreensDidSleep:),
                ),
                (
                    NSWorkspaceScreensDidWakeNotification,
                    sel!(onScreensDidWake:),
                ),
            ];
            for (name, selector) in notifications {
                if !name.is_null() {
                    let _: () = msg_send![
                        center,
                        addObserver: observer
                        selector: selector
                        name: name
                        object: nil
                    ];
                }
            }
        }
    }

    pub(super) fn current_power_state() -> SystemPowerState {
        if let Some(runtime) = RUNTIME.get() {
            let guard = runtime.tracker.lock().unwrap_or_else(|e| e.into_inner());
            return SystemPowerState {
                suspended: guard.is_suspended(),
            };
        }
        SystemPowerState {
            suspended: are_all_online_displays_asleep(),
        }
    }
}

#[cfg(not(all(target_os = "macos", not(feature = "e2e-testing"))))]
mod platform {
    use super::SystemPowerState;

    pub(super) fn install_observer(_app: tauri::AppHandle) {}

    pub(super) fn current_power_state() -> SystemPowerState {
        SystemPowerState { suspended: false }
    }
}

#[cfg(test)]
mod tests {
    use super::PowerTracker;

    #[test]
    fn normal_sleep_and_wake_transitions_deduplicate_events() {
        let mut tracker = PowerTracker::new(false);
        assert!(!tracker.is_suspended());

        assert_eq!(tracker.on_screens_did_sleep(), Some(true));
        assert!(tracker.is_suspended());
        assert_eq!(tracker.on_will_sleep(), (None, 1));
        assert!(tracker.is_suspended());

        assert_eq!(tracker.on_did_wake(false), Some(false));
        assert!(!tracker.is_suspended());
        assert_eq!(tracker.on_screens_did_wake(), None);
        assert!(!tracker.is_suspended());
    }

    #[test]
    fn dark_wake_cycles_keep_suspended_until_screens_wake() {
        let mut tracker = PowerTracker::new(false);
        assert_eq!(tracker.on_will_sleep(), (Some(true), 1));

        for cycle in 2..=12 {
            assert_eq!(tracker.on_did_wake(true), None);
            assert!(tracker.is_suspended());
            assert_eq!(tracker.on_will_sleep(), (None, cycle));
            assert!(tracker.is_suspended());
        }

        // Lid opens: DidWake arrives slightly before display turns on, then ScreensDidWake fires.
        assert_eq!(tracker.on_did_wake(true), None);
        assert!(tracker.is_suspended());
        assert_eq!(tracker.on_screens_did_wake(), Some(false));
        assert!(!tracker.is_suspended());
    }

    #[test]
    fn post_wake_display_recheck_wakes_only_if_still_awake() {
        let mut tracker = PowerTracker::new(false);
        assert_eq!(tracker.on_will_sleep(), (Some(true), 1));
        assert_eq!(tracker.on_did_wake(true), None);

        // Delayed 500 ms re-query finds external monitor is now awake.
        assert_eq!(tracker.refresh_displays(false), Some(false));
        assert!(!tracker.is_suspended());

        // If another sleep intervened before the recheck ran, stay suspended.
        assert_eq!(tracker.on_will_sleep(), (Some(true), 2));
        assert_eq!(tracker.refresh_displays(false), None);
        assert!(tracker.is_suspended());
    }

    #[test]
    fn display_only_sleep_and_wake_track_independently() {
        let mut tracker = PowerTracker::new(false);
        assert_eq!(tracker.on_screens_did_sleep(), Some(true));
        assert!(tracker.is_suspended());
        assert_eq!(tracker.on_screens_did_wake(), Some(false));
        assert!(!tracker.is_suspended());
    }

    #[test]
    fn aborted_sleep_check_recovers_only_matching_generation_with_awake_displays() {
        let mut tracker = PowerTracker::new(false);
        let (changed, gen1) = tracker.on_will_sleep();
        assert_eq!(changed, Some(true));

        // Wrong generation or asleep displays must not wake.
        assert_eq!(tracker.on_aborted_sleep_check(gen1 + 1, false), None);
        assert_eq!(tracker.on_aborted_sleep_check(gen1, true), None);
        assert!(tracker.is_suspended());

        // Matching generation with awake displays clears aborted sleep.
        assert_eq!(tracker.on_aborted_sleep_check(gen1, false), Some(false));
        assert!(!tracker.is_suspended());
    }

    #[cfg(all(target_os = "macos", not(feature = "e2e-testing")))]
    #[test]
    fn macos_online_display_sleep_query_smoke() {
        let _ = super::platform::are_all_online_displays_asleep();
    }
}
