//! Noninteractive access to the desktop platform credential store.
//!
//! Novelist-managed account and project secret callbacks must not raise an
//! operating-system authorization prompt. On macOS every credential callback runs only after optional
//! Keychain user interaction has been disabled for this process, so a record
//! that would need authorization fails with an access error instead of asking.
//! The restriction denies interaction; it never grants access, and nothing here
//! can re-enable interaction. If the restriction cannot be established and
//! verified, the callback does not run and the store is reported unavailable.
//! Other desktop platforms keep their existing behavior.

use crate::error::AppError;

#[cfg(any(target_os = "macos", test))]
const SECURE_STORAGE_UNAVAILABLE: &str = "account_secure_storage_unavailable";

#[cfg(any(target_os = "macos", test))]
fn unavailable() -> AppError {
    AppError::Custom(SECURE_STORAGE_UNAVAILABLE.into())
}

/// Process-wide control over optional OS authorization UI.
///
/// Deliberately exposes no operation that could allow interaction.
#[cfg(any(target_os = "macos", test))]
pub(crate) trait InteractionPolicy {
    /// Disallows optional user interaction for this process.
    fn deny_user_interaction(&self) -> Result<(), i32>;
    /// Reports whether optional user interaction is currently allowed.
    fn user_interaction_allowed(&self) -> Result<bool, i32>;
}

/// Runs `access` only after `policy` has denied and verifiably suppressed user
/// interaction. Any policy failure fails closed before `access` executes.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn run_noninteractive<P, T>(
    policy: &P,
    access: impl FnOnce() -> Result<T, AppError>,
) -> Result<T, AppError>
where
    P: InteractionPolicy + ?Sized,
{
    policy.deny_user_interaction().map_err(|_| unavailable())?;
    match policy.user_interaction_allowed() {
        Ok(false) => access(),
        Ok(true) | Err(_) => Err(unavailable()),
    }
}

/// Runs a blocking desktop credential-store callback without permitting OS
/// authorization UI. Call this inside the blocking task, immediately around
/// the store operation, so the check and the access happen on the same path.
#[cfg(target_os = "macos")]
pub(crate) fn without_user_interaction<T>(
    access: impl FnOnce() -> Result<T, AppError>,
) -> Result<T, AppError> {
    run_noninteractive(&macos::ProcessPolicy, access)
}

/// Other desktop platforms retain their existing credential-store behavior.
#[cfg(not(target_os = "macos"))]
pub(crate) fn without_user_interaction<T>(
    access: impl FnOnce() -> Result<T, AppError>,
) -> Result<T, AppError> {
    access()
}

#[cfg(target_os = "macos")]
mod macos {
    use super::InteractionPolicy;

    type Boolean = u8;
    type OSStatus = i32;

    const ERR_SEC_SUCCESS: OSStatus = 0;

    #[link(name = "Security", kind = "framework")]
    unsafe extern "C" {
        fn SecKeychainSetUserInteractionAllowed(state: Boolean) -> OSStatus;
        fn SecKeychainGetUserInteractionAllowed(state: *mut Boolean) -> OSStatus;
    }

    /// Security.framework's process-wide user-interaction setting. Only ever
    /// set to false; the previous value is intentionally never restored.
    pub(super) struct ProcessPolicy;

    impl InteractionPolicy for ProcessPolicy {
        fn deny_user_interaction(&self) -> Result<(), i32> {
            // SAFETY: plain value argument; documented in SecKeychain.h.
            let status = unsafe { SecKeychainSetUserInteractionAllowed(0) };
            if status == ERR_SEC_SUCCESS {
                Ok(())
            } else {
                Err(status)
            }
        }

        fn user_interaction_allowed(&self) -> Result<bool, i32> {
            // Start from "allowed" so an unwritten result fails closed.
            let mut state: Boolean = 1;
            // SAFETY: `state` is a valid, writable Boolean for the call.
            let status = unsafe { SecKeychainGetUserInteractionAllowed(&mut state) };
            if status == ERR_SEC_SUCCESS {
                Ok(state != 0)
            } else {
                Err(status)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum Call {
        Deny,
        Query,
    }

    /// Deterministic stand-in for the OS policy; never touches a real store.
    struct FakePolicy {
        deny: Result<(), i32>,
        allowed_after_deny: Result<bool, i32>,
        calls: RefCell<Vec<Call>>,
    }

    impl FakePolicy {
        fn new(deny: Result<(), i32>, allowed_after_deny: Result<bool, i32>) -> Self {
            Self {
                deny,
                allowed_after_deny,
                calls: RefCell::new(Vec::new()),
            }
        }
    }

    impl InteractionPolicy for FakePolicy {
        fn deny_user_interaction(&self) -> Result<(), i32> {
            self.calls.borrow_mut().push(Call::Deny);
            self.deny
        }

        fn user_interaction_allowed(&self) -> Result<bool, i32> {
            self.calls.borrow_mut().push(Call::Query);
            self.allowed_after_deny
        }
    }

    fn is_unavailable<T>(result: &Result<T, AppError>) -> bool {
        matches!(result, Err(AppError::Custom(message)) if message == SECURE_STORAGE_UNAVAILABLE)
    }

    #[test]
    fn suppression_failure_never_runs_reads_writes_or_deletes() {
        // errSecInteractionNotAllowed / errSecAuthFailed style statuses.
        let failing = [
            (Err(-25308), Ok(false)),
            (Ok(()), Err(-25293)),
            // Suppression reported success but interaction is still allowed.
            (Ok(()), Ok(true)),
        ];
        for (deny, allowed) in failing {
            for operation in ["read", "write", "delete"] {
                let policy = FakePolicy::new(deny, allowed);
                let executed = Cell::new(false);
                let result = run_noninteractive(&policy, || {
                    executed.set(true);
                    Ok(operation)
                });
                assert!(!executed.get(), "{operation} ran without suppression");
                assert!(is_unavailable(&result), "{operation} did not fail closed");
            }
        }
    }

    #[test]
    fn verified_suppression_runs_the_callback_once_and_never_enables_ui() {
        let policy = FakePolicy::new(Ok(()), Ok(false));
        let runs = Cell::new(0);
        let result = run_noninteractive(&policy, || {
            runs.set(runs.get() + 1);
            Ok::<_, AppError>(Some("value"))
        });
        assert_eq!(result.unwrap(), Some("value"));
        assert_eq!(runs.get(), 1);
        // The only mutation ever issued is a denial, and it precedes the check.
        assert_eq!(*policy.calls.borrow(), [Call::Deny, Call::Query]);
    }

    #[test]
    fn callback_results_pass_through_without_conversion() {
        // A missing record stays "missing" and a store error stays an error;
        // the guard neither invents values nor rewrites failures.
        let policy = FakePolicy::new(Ok(()), Ok(false));
        let missing = run_noninteractive(&policy, || Ok::<Option<String>, AppError>(None));
        assert!(matches!(missing, Ok(None)));
        let denied = run_noninteractive(&policy, || {
            Err::<Option<String>, _>(AppError::Custom("distinct-callback-error".into()))
        });
        assert!(
            matches!(denied, Err(AppError::Custom(message)) if message == "distinct-callback-error")
        );
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn other_platforms_run_the_callback_unchanged() {
        let runs = Cell::new(0);
        let result = without_user_interaction(|| {
            runs.set(runs.get() + 1);
            Ok::<Option<String>, AppError>(None)
        });
        assert!(matches!(result, Ok(None)));
        assert_eq!(runs.get(), 1);
        let failed = without_user_interaction(|| {
            Err::<(), _>(AppError::Custom(SECURE_STORAGE_UNAVAILABLE.into()))
        });
        assert!(is_unavailable(&failed));
    }

    /// Touches only this test process's Security.framework interaction policy
    /// (Set false / Get); it reads, writes, and deletes no Keychain record.
    #[cfg(target_os = "macos")]
    #[test]
    fn macos_process_policy_suppresses_interaction() {
        let policy = macos::ProcessPolicy;
        assert_eq!(policy.deny_user_interaction(), Ok(()));
        assert_eq!(policy.user_interaction_allowed(), Ok(false));
        let ran = Cell::new(false);
        let result = without_user_interaction(|| {
            ran.set(true);
            Ok::<_, AppError>(())
        });
        assert!(result.is_ok());
        assert!(ran.get());
        assert_eq!(policy.user_interaction_allowed(), Ok(false));
    }
}
