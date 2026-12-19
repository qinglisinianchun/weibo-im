//! Login shell environment capture (ADR-0003 D8).
//!
//! A Finder-launched app sees only a minimal environment, so the bundled Node service, and the ACP adapters it
//! spawns later, would miss the PATH entries, proxies, and API keys a terminal user has in `.zshrc`. We ask the
//! user's login shell to print its environment behind a sentinel, keep only well-formed `NAME=value` records
//! after it, and fall back to a plain login shell and finally a fixed PATH. Captured values are never logged;
//! only how each attempt ended is, so a fallback can be diagnosed from `desktop.log`.

use std::{
    collections::HashMap,
    ffi::OsString,
    fmt, io,
    io::Read,
    process::{Command, ExitStatus, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

pub const CAPTURE_TIMEOUT: Duration = Duration::from_secs(10);
pub const DEFAULT_SHELL: &str = "/bin/zsh";
pub const FALLBACK_PATH: &str = "/usr/local/bin:/usr/bin:/bin:/opt/homebrew/bin";
/// Variables the Node service must never inherit, whether from the login shell or from this process.
pub const REMOVED_VARIABLES: [&str; 4] =
    ["NODE_OPTIONS", "NODE_PATH", "WEIBO_COOKIE", "WEIBO_IM_DB"];

const SENTINEL: &[u8] = b"\0__WEIBO_ENV__\0";
const CAPTURE_SCRIPT: &str = r#"printf "\0__WEIBO_ENV__\0"; env -0"#;
/// Interactive login shell first (reads `.zshrc`), then a plain login shell.
const SHELL_FLAGS: [&str; 2] = ["-ilc", "-lc"];
/// After the shell has exited, how long to keep collecting bytes that are still in the pipe.
const DRAIN_SILENCE: Duration = Duration::from_millis(200);
const DRAIN_LIMIT: Duration = Duration::from_secs(2);

pub type Environment = HashMap<OsString, OsString>;

pub struct CapturedEnvironment {
    pub variables: Environment,
    /// How the variables were obtained, including why earlier attempts failed. Contains shell paths, flags,
    /// exit statuses, and timings only, never variable names or values, so it is safe to log.
    pub source: String,
}

enum CaptureFailure {
    Io(io::Error),
    Timeout(Duration),
    Exit(ExitStatus),
    NoRecords,
}

impl fmt::Display for CaptureFailure {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(error) => write!(formatter, "could not run ({})", error.kind()),
            Self::Timeout(timeout) => write!(formatter, "did not exit within {timeout:?}"),
            Self::Exit(status) => write!(formatter, "exited with {status}"),
            Self::NoRecords => {
                formatter.write_str("printed no environment records after the sentinel")
            }
        }
    }
}

pub fn login_shell() -> String {
    std::env::var("SHELL")
        .ok()
        .filter(|shell| !shell.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_SHELL.to_string())
}

/// Runs the capture chain: `$SHELL -ilc`, then `$SHELL -lc`, then a fixed PATH.
pub fn capture(shell: &str, timeout: Duration) -> CapturedEnvironment {
    let mut failures = Vec::new();
    for flags in SHELL_FLAGS {
        let attempt = run_capture(shell, flags, timeout)
            .and_then(|output| parse(&output).ok_or(CaptureFailure::NoRecords));
        match attempt {
            Ok(variables) => {
                return CapturedEnvironment {
                    variables,
                    source: describe(&format!("{shell} {flags}"), &failures),
                }
            }
            Err(failure) => failures.push(format!("{shell} {flags} {failure}")),
        }
    }
    let mut variables = Environment::new();
    variables.insert(OsString::from("PATH"), OsString::from(FALLBACK_PATH));
    CapturedEnvironment {
        variables,
        source: describe("fixed PATH fallback", &failures),
    }
}

fn describe(outcome: &str, failures: &[String]) -> String {
    if failures.is_empty() {
        outcome.to_string()
    } else {
        format!("{outcome} (after: {})", failures.join("; "))
    }
}

/// Layers the captured variables over the inherited environment, strips the blocked names from both, and then
/// forces the values the desktop runtime owns. Order matters: `env_remove` masks inherited values as well.
pub fn apply(command: &mut Command, captured: &Environment, forced: &[(&str, OsString)]) {
    command.envs(captured);
    for name in REMOVED_VARIABLES {
        command.env_remove(name);
    }
    for (name, value) in forced {
        command.env(name, value);
    }
}

/// Keeps only records after the sentinel whose name matches `^[A-Za-z_][A-Za-z0-9_]*=`; anything the user's rc
/// files print before the sentinel is ignored. Returns `None` when the sentinel is missing or nothing parsed.
pub fn parse(output: &[u8]) -> Option<Environment> {
    let start = output
        .windows(SENTINEL.len())
        .position(|window| window == SENTINEL)?
        + SENTINEL.len();
    let variables: Environment = output[start..]
        .split(|byte| *byte == 0)
        .filter_map(parse_record)
        .collect();
    (!variables.is_empty()).then_some(variables)
}

fn parse_record(record: &[u8]) -> Option<(OsString, OsString)> {
    let separator = record.iter().position(|byte| *byte == b'=')?;
    let (name, value) = (&record[..separator], &record[separator + 1..]);
    let (first, rest) = name.split_first()?;
    if !(first.is_ascii_alphabetic() || *first == b'_') {
        return None;
    }
    if !rest
        .iter()
        .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'_')
    {
        return None;
    }
    Some((os_string(name), os_string(value)))
}

fn os_string(bytes: &[u8]) -> OsString {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStringExt;
        OsString::from_vec(bytes.to_vec())
    }
    #[cfg(not(unix))]
    {
        OsString::from(String::from_utf8_lossy(bytes).into_owned())
    }
}

/// Runs `<shell> <flags> '<script>'` with stdin closed and returns what it wrote to stdout, provided the shell
/// itself exits successfully within the timeout. Stdout is drained on a helper thread so a large environment
/// cannot deadlock the pipe.
fn run_capture(shell: &str, flags: &str, timeout: Duration) -> Result<Vec<u8>, CaptureFailure> {
    let mut child = Command::new(shell)
        .args([flags, CAPTURE_SCRIPT])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(CaptureFailure::Io)?;
    let mut stdout = child.stdout.take().expect("stdout was requested as a pipe");
    let (sender, receiver) = mpsc::channel();
    thread::spawn(move || {
        let mut chunk = [0u8; 8192];
        loop {
            match stdout.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(count) => {
                    if sender.send(chunk[..count].to_vec()).is_err() {
                        break;
                    }
                }
            }
        }
    });
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(25)),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(CaptureFailure::Timeout(timeout));
            }
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(CaptureFailure::Io(error));
            }
        }
    };
    if !status.success() {
        return Err(CaptureFailure::Exit(status));
    }
    // `env -0` finished before the shell exited, so the records are already in the pipe or in the channel.
    // Rc files may leave a background job holding stdout open, so wait for a short silence, not for EOF.
    let mut output = Vec::new();
    let drain_deadline = Instant::now() + DRAIN_LIMIT;
    while Instant::now() < drain_deadline {
        match receiver.recv_timeout(DRAIN_SILENCE) {
            Ok(chunk) => output.extend_from_slice(&chunk),
            Err(_) => break,
        }
    }
    Ok(output)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::{fs, path::PathBuf};

    struct FakeShell {
        directory: PathBuf,
        path: String,
    }

    impl FakeShell {
        /// Writes an executable `sh` script whose `$1` is the flag set (`-ilc` / `-lc`) and `$2` the capture script.
        fn new(name: &str, body: &str) -> Self {
            use std::os::unix::fs::PermissionsExt;
            let directory =
                std::env::temp_dir().join(format!("weibo-login-env-{}-{name}", std::process::id()));
            fs::create_dir_all(&directory).unwrap();
            let script = directory.join("shell");
            fs::write(&script, format!("#!/bin/sh\n{body}\n")).unwrap();
            fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
            Self {
                path: script.to_string_lossy().into_owned(),
                directory,
            }
        }

        fn write(&self, name: &str, bytes: &[u8]) -> String {
            let file = self.directory.join(name);
            fs::write(&file, bytes).unwrap();
            file.to_string_lossy().into_owned()
        }
    }

    impl Drop for FakeShell {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.directory);
        }
    }

    fn value(environment: &Environment, name: &str) -> Option<String> {
        environment
            .get(&OsString::from(name))
            .map(|value| value.to_string_lossy().into_owned())
    }

    const SAMPLE: &[u8] = b"Welcome banner\n\0__WEIBO_ENV__\0PATH=/opt/homebrew/bin:/usr/bin\0MULTI=line one\nline two\0_UNDERSCORE=ok\0BAD-NAME=1\x001LEADING=2\0=missing\0noequals\0";

    #[test]
    fn parse_keeps_only_well_formed_records_after_the_sentinel() {
        let environment = parse(SAMPLE).expect("sentinel present");
        assert_eq!(
            value(&environment, "PATH").as_deref(),
            Some("/opt/homebrew/bin:/usr/bin")
        );
        assert_eq!(
            value(&environment, "MULTI").as_deref(),
            Some("line one\nline two")
        );
        assert_eq!(value(&environment, "_UNDERSCORE").as_deref(), Some("ok"));
        assert_eq!(environment.len(), 3);
        assert!(!environment.contains_key(&OsString::from("BAD-NAME")));
        assert!(!environment.contains_key(&OsString::from("1LEADING")));
        assert!(!environment.contains_key(&OsString::from("Welcome banner\n")));
    }

    #[test]
    fn parse_requires_the_sentinel_and_at_least_one_record() {
        assert!(parse(b"PATH=/usr/bin\0HOME=/x\0").is_none());
        assert!(parse(b"banner\0__WEIBO_ENV__\0").is_none());
        assert!(parse(b"").is_none());
    }

    #[test]
    fn capture_prefers_the_interactive_login_shell() {
        let shell = FakeShell::new("interactive", "cat \"$(dirname \"$0\")/$1.bin\"");
        shell.write("-ilc.bin", SAMPLE);
        shell.write("-lc.bin", b"\0__WEIBO_ENV__\0PATH=/plain-login\0");
        let captured = capture(&shell.path, Duration::from_secs(5));
        assert_eq!(captured.source, format!("{} -ilc", shell.path));
        assert_eq!(
            value(&captured.variables, "PATH").as_deref(),
            Some("/opt/homebrew/bin:/usr/bin")
        );
    }

    #[test]
    fn capture_falls_back_to_the_plain_login_shell_when_interactive_fails() {
        let shell = FakeShell::new(
            "login-fallback",
            "[ \"$1\" = \"-ilc\" ] && exit 3\ncat \"$(dirname \"$0\")/output.bin\"",
        );
        shell.write("output.bin", b"\0__WEIBO_ENV__\0PATH=/plain-login\0");
        let captured = capture(&shell.path, Duration::from_secs(5));
        assert_eq!(
            captured.source,
            format!(
                "{0} -lc (after: {0} -ilc exited with exit status: 3)",
                shell.path
            )
        );
        assert_eq!(
            value(&captured.variables, "PATH").as_deref(),
            Some("/plain-login")
        );
    }

    #[test]
    fn capture_falls_back_to_the_fixed_path_when_both_shells_fail() {
        let shell = FakeShell::new("broken", "printf 'PATH=/no-sentinel\\0'");
        let captured = capture(&shell.path, Duration::from_secs(5));
        assert!(captured.source.starts_with("fixed PATH fallback (after: "));
        assert!(captured
            .source
            .contains("-ilc printed no environment records after the sentinel"));
        assert!(captured
            .source
            .contains("-lc printed no environment records after the sentinel"));
        assert_eq!(captured.variables.len(), 1);
        assert_eq!(
            value(&captured.variables, "PATH").as_deref(),
            Some(FALLBACK_PATH)
        );

        let missing = capture("/nonexistent/weibo-shell", Duration::from_secs(5));
        assert!(missing.source.starts_with("fixed PATH fallback (after: "));
        assert!(missing
            .source
            .contains("-ilc could not run (entity not found)"));
    }

    #[test]
    fn capture_kills_a_hung_shell_after_the_timeout() {
        let shell = FakeShell::new("hung", "sleep 30");
        let started = Instant::now();
        let captured = capture(&shell.path, Duration::from_millis(300));
        assert!(captured.source.starts_with("fixed PATH fallback (after: "));
        assert!(captured.source.contains("-ilc did not exit within 300ms"));
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "both attempts must respect the timeout"
        );
    }

    #[test]
    fn capture_does_not_wait_for_background_jobs_holding_stdout() {
        // The shell prints the records and exits, but a job it started keeps the stdout pipe open.
        let shell = FakeShell::new(
            "background-job",
            "cat \"$(dirname \"$0\")/output.bin\"\nsleep 5 &",
        );
        shell.write("output.bin", b"\0__WEIBO_ENV__\0PATH=/from-interactive\0");
        let started = Instant::now();
        let captured = capture(&shell.path, Duration::from_secs(5));
        assert_eq!(captured.source, format!("{} -ilc", shell.path));
        assert_eq!(
            value(&captured.variables, "PATH").as_deref(),
            Some("/from-interactive")
        );
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "must not wait for the pipe to reach EOF"
        );
    }

    #[test]
    fn the_real_capture_script_works_with_the_system_shell() {
        let captured = capture("/bin/sh", CAPTURE_TIMEOUT);
        assert_eq!(captured.source, "/bin/sh -ilc");
        assert!(value(&captured.variables, "PATH").is_some());
    }

    #[test]
    fn apply_layers_captured_over_inherited_then_removes_and_forces() {
        let mut captured = Environment::new();
        captured.insert("WEIBO_CAPTURED_ONLY".into(), "from-shell".into());
        captured.insert("NODE_OPTIONS".into(), "--from-shell".into());
        captured.insert("PORT".into(), "1".into());
        let mut command = Command::new("/usr/bin/env");
        command
            .arg("-0")
            .env("NODE_PATH", "inherited")
            .env("WEIBO_COOKIE", "inherited");
        apply(
            &mut command,
            &captured,
            &[
                ("PORT", OsString::from("43183")),
                ("NODE_ENV", OsString::from("production")),
            ],
        );
        let output = command.output().unwrap();
        assert!(output.status.success());
        let environment: Environment = output
            .stdout
            .split(|byte| *byte == 0)
            .filter_map(parse_record)
            .collect();
        assert_eq!(
            value(&environment, "WEIBO_CAPTURED_ONLY").as_deref(),
            Some("from-shell")
        );
        assert_eq!(value(&environment, "PORT").as_deref(), Some("43183"));
        assert_eq!(
            value(&environment, "NODE_ENV").as_deref(),
            Some("production")
        );
        for name in REMOVED_VARIABLES {
            assert!(
                !environment.contains_key(&OsString::from(name)),
                "{name} must be removed"
            );
        }
    }
}
