//! Authentication completes on an upstream verdict, never on a cookie-presence check.
//! One orchestration serves interactive login and silent renewal: both wait for the WebView's
//! cookie store to hold a credential that Weibo accepts, then commit it with the account it names.
use std::time::Duration;
use tokio::time::Instant;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Validation {
    /// Weibo accepted the credential; carries the numeric UID of the account it belongs to.
    Valid(String),
    Rejected,
    Unavailable,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    Waiting,
    Checking,
    Rejected,
    Offline,
}

pub trait LoginHost {
    fn is_open(&self) -> bool;
    /// Weibo has sent the WebView to its sign-in or visitor page: only a person can continue.
    fn needs_user(&self) -> bool;
    fn candidate(&self) -> Result<String, String>;
    /// Must recheck ownership/cancellation atomically with writing the session.
    fn commit(&self, header: &str, uid: &str) -> Result<(), String>;
    fn phase(&self, phase: Phase);
}

pub trait Validator {
    async fn validate(&self, header: &str) -> Validation;
}

/// Error codes: `cancelled`, `login_required` (`needs_user`), `unavailable` (the deadline passed
/// while Weibo could not be reached), `timeout` (it passed for any other reason), or the host's
/// own `candidate`/`commit` failures.
pub async fn run(
    host: &impl LoginHost,
    validator: &impl Validator,
    timeout: Duration,
) -> Result<usize, String> {
    let deadline = Instant::now() + timeout;
    let mut previous = String::new();
    let mut retry_at = Instant::now();
    let mut last_verdict = None;
    let expired = |last: &Option<Validation>| match last {
        Some(Validation::Unavailable) => "unavailable".to_string(),
        _ => "timeout".to_string(),
    };
    host.phase(Phase::Waiting);
    loop {
        if !host.is_open() {
            return Err("cancelled".into());
        }
        if Instant::now() >= deadline {
            return Err(expired(&last_verdict));
        }
        let header = host.candidate()?;
        if has_candidate(&header) && (header != previous || Instant::now() >= retry_at) {
            host.phase(Phase::Checking);
            // Both the individual request and the whole interaction have bounded lifetimes.
            let mut verification = Box::pin(validator.validate(&header));
            let verdict = loop {
                if !host.is_open() {
                    return Err("cancelled".into());
                }
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return Err(expired(&last_verdict));
                }
                if let Ok(verdict) = tokio::time::timeout(
                    remaining.min(Duration::from_millis(200)),
                    &mut verification,
                )
                .await
                {
                    break verdict;
                }
            };
            drop(verification);
            if !host.is_open() {
                return Err("cancelled".into());
            }
            match &verdict {
                Validation::Valid(uid) => {
                    // SSO may replace cookies while the request is in flight.
                    if host.candidate()? != header {
                        continue;
                    }
                    host.commit(&header, uid)?;
                    return Ok(header
                        .split(';')
                        .filter(|part| !part.trim().is_empty())
                        .count());
                }
                Validation::Rejected => host.phase(Phase::Rejected),
                Validation::Unavailable => host.phase(Phase::Offline),
            }
            last_verdict = Some(verdict);
            previous = header;
            retry_at = Instant::now() + Duration::from_secs(5);
        }
        // Checked after the candidate so a store that is already valid wins over a stale signal.
        if host.needs_user() {
            return Err("login_required".into());
        }
        tokio::time::sleep(Duration::from_millis(800)).await;
    }
}

/// A candidate is worth verifying, not evidence that the user is authenticated.
pub fn has_candidate(header: &str) -> bool {
    header.split(';').any(
        |pair| matches!(pair.trim().split_once('='), Some(("SUB", value)) if !value.is_empty()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};
    use std::collections::VecDeque;

    const LOGIN: Duration = Duration::from_secs(300);

    impl Validation {
        fn valid() -> Self {
            Validation::Valid("1".into())
        }
    }

    struct Host {
        open: Cell<bool>,
        needs_user: Cell<bool>,
        cookie: RefCell<String>,
        saved: RefCell<Vec<(String, String)>>,
        phases: RefCell<Vec<Phase>>,
        write_fails: bool,
    }
    impl Host {
        fn new(cookie: &str) -> Self {
            Self {
                open: Cell::new(true),
                needs_user: Cell::new(false),
                cookie: RefCell::new(cookie.into()),
                saved: RefCell::new(vec![]),
                phases: RefCell::new(vec![]),
                write_fails: false,
            }
        }
    }
    impl LoginHost for Host {
        fn is_open(&self) -> bool {
            self.open.get()
        }
        fn needs_user(&self) -> bool {
            self.needs_user.get()
        }
        fn candidate(&self) -> Result<String, String> {
            Ok(self.cookie.borrow().clone())
        }
        fn commit(&self, header: &str, uid: &str) -> Result<(), String> {
            if self.write_fails {
                return Err("save_failed".into());
            }
            self.saved.borrow_mut().push((header.into(), uid.into()));
            Ok(())
        }
        fn phase(&self, phase: Phase) {
            self.phases.borrow_mut().push(phase);
        }
    }
    struct FakeValidator<'a> {
        replies: RefCell<VecDeque<Validation>>,
        seen: RefCell<Vec<String>>,
        host: &'a Host,
        cancel: bool,
    }
    impl<'a> FakeValidator<'a> {
        fn new(host: &'a Host, replies: &[Validation]) -> Self {
            Self {
                replies: RefCell::new(replies.iter().cloned().collect()),
                seen: RefCell::new(vec![]),
                host,
                cancel: false,
            }
        }
    }
    impl Validator for FakeValidator<'_> {
        async fn validate(&self, header: &str) -> Validation {
            self.seen.borrow_mut().push(header.into());
            if self.cancel {
                self.host.open.set(false);
            }
            self.replies
                .borrow_mut()
                .pop_front()
                .unwrap_or(Validation::Rejected)
        }
    }

    #[tokio::test(start_paused = true)]
    async fn rejected_old_sub_never_closes_as_success_or_overwrites_session() {
        let host = Host::new("SUB=expired");
        let validator = FakeValidator::new(&host, &[]);
        assert_eq!(
            run(&host, &validator, Duration::from_secs(12)).await,
            Err("timeout".into())
        );
        assert!(host.saved.borrow().is_empty());
        assert!(host.phases.borrow().contains(&Phase::Rejected));
        assert!(
            validator.seen.borrow().len() <= 3,
            "back off rejected credentials"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn expired_then_new_credentials_are_verified_before_commit() {
        let host = Host::new("SUB=expired");
        struct ChangedCookie<'a>(&'a Host);
        impl Validator for ChangedCookie<'_> {
            async fn validate(&self, header: &str) -> Validation {
                if header == "SUB=expired" {
                    *self.0.cookie.borrow_mut() = "SUB=new-account".into();
                    Validation::Rejected
                } else {
                    Validation::valid()
                }
            }
        }
        assert_eq!(run(&host, &ChangedCookie(&host), LOGIN).await, Ok(1));
        assert_eq!(
            *host.saved.borrow(),
            vec![("SUB=new-account".to_string(), "1".to_string())]
        );
    }

    #[tokio::test(start_paused = true)]
    async fn network_recovers_without_changing_cookie_or_reopening_window() {
        let host = Host::new("SUB=candidate");
        let validator = FakeValidator::new(&host, &[Validation::Unavailable, Validation::valid()]);
        assert_eq!(run(&host, &validator, LOGIN).await, Ok(1));
        assert!(host.phases.borrow().contains(&Phase::Offline));
        assert_eq!(validator.seen.borrow().len(), 2);
        assert_eq!(host.saved.borrow().len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn closing_or_logging_out_during_validation_discards_late_success() {
        let host = Host::new("SUB=candidate");
        let mut validator = FakeValidator::new(&host, &[Validation::valid()]);
        validator.cancel = true;
        assert_eq!(run(&host, &validator, LOGIN).await, Err("cancelled".into()));
        assert!(host.saved.borrow().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn write_failure_is_not_login_success() {
        let mut host = Host::new("SUB=candidate");
        host.write_fails = true;
        let validator = FakeValidator::new(&host, &[Validation::valid()]);
        assert_eq!(
            run(&host, &validator, LOGIN).await,
            Err("save_failed".into())
        );
    }

    #[tokio::test(start_paused = true)]
    async fn no_cookie_means_waiting_not_success() {
        let host = Host::new("SUBP=not-a-session; SUB=");
        let validator = FakeValidator::new(&host, &[Validation::valid()]);
        assert_eq!(
            run(&host, &validator, Duration::from_secs(2)).await,
            Err("timeout".into())
        );
        assert!(validator.seen.borrow().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_cookie_replaced_during_validation_must_be_verified_again() {
        let host = Host::new("SUB=old-account");
        struct ChangedDuringCheck<'a>(&'a Host, Cell<usize>);
        impl Validator for ChangedDuringCheck<'_> {
            async fn validate(&self, _: &str) -> Validation {
                self.1.set(self.1.get() + 1);
                *self.0.cookie.borrow_mut() = "SUB=new-account".into();
                Validation::valid()
            }
        }
        let validator = ChangedDuringCheck(&host, Cell::new(0));
        assert_eq!(run(&host, &validator, LOGIN).await, Ok(1));
        assert_eq!(validator.1.get(), 2);
        assert_eq!(
            *host.saved.borrow(),
            vec![("SUB=new-account".to_string(), "1".to_string())]
        );
    }

    #[tokio::test(start_paused = true)]
    async fn cancellation_interrupts_a_stalled_request_promptly() {
        let host = Host::new("SUB=candidate");
        struct CancelWhilePending<'a>(&'a Host);
        impl Validator for CancelWhilePending<'_> {
            async fn validate(&self, _: &str) -> Validation {
                self.0.open.set(false);
                std::future::pending().await
            }
        }
        let started = Instant::now();
        assert_eq!(
            run(&host, &CancelWhilePending(&host), LOGIN).await,
            Err("cancelled".into())
        );
        assert!(started.elapsed() <= Duration::from_millis(200));
        assert!(host.saved.borrow().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn the_account_uid_is_committed_with_the_verified_credential() {
        let host = Host::new("SUB=renewed");
        let validator = FakeValidator::new(&host, &[Validation::Valid("5551234".into())]);
        assert_eq!(run(&host, &validator, LOGIN).await, Ok(1));
        assert_eq!(
            *host.saved.borrow(),
            vec![("SUB=renewed".to_string(), "5551234".to_string())]
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_store_that_weibo_sends_to_sign_in_ends_silently_as_login_required() {
        let host = Host::new("SUB=expired");
        host.needs_user.set(true);
        let validator = FakeValidator::new(&host, &[Validation::Rejected]);
        assert_eq!(
            run(&host, &validator, LOGIN).await,
            Err("login_required".into())
        );
        assert_eq!(validator.seen.borrow().len(), 1);
        assert!(host.saved.borrow().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_store_that_is_still_valid_wins_over_a_sign_in_signal() {
        let host = Host::new("SUB=still-valid");
        host.needs_user.set(true);
        let validator = FakeValidator::new(&host, &[Validation::valid()]);
        assert_eq!(run(&host, &validator, LOGIN).await, Ok(1));
    }

    #[tokio::test(start_paused = true)]
    async fn a_deadline_reached_while_offline_is_not_reported_as_needing_login() {
        let host = Host::new("SUB=candidate");
        let validator = FakeValidator::new(&host, &vec![Validation::Unavailable; 8]);
        assert_eq!(
            run(&host, &validator, Duration::from_secs(12)).await,
            Err("unavailable".into())
        );
    }

    #[tokio::test(start_paused = true)]
    async fn stalled_validation_cannot_exceed_login_deadline() {
        struct Stalled;
        impl Validator for Stalled {
            async fn validate(&self, _: &str) -> Validation {
                std::future::pending().await
            }
        }
        let host = Host::new("SUB=candidate");
        assert_eq!(
            run(&host, &Stalled, Duration::from_secs(2)).await,
            Err("timeout".into())
        );
        assert!(host.saved.borrow().is_empty());
    }
}
