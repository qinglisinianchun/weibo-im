use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::Manager;
use tempfile::NamedTempFile;
use uuid::Uuid;

const SETTINGS_FILE: &str = "agent-profiles.json";
const SETTINGS_VERSION: u32 = 1;
const MAX_PROFILES: usize = 128;
const MAX_FILE_BYTES: u64 = 1024 * 1024;
static SETTINGS_WRITE: Mutex<()> = Mutex::new(());

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct AgentSettings {
    version: u32,
    agents: Vec<AgentProfile>,
}

impl Default for AgentSettings {
    fn default() -> Self {
        Self {
            version: SETTINGS_VERSION,
            agents: Vec::new(),
        }
    }
}

#[derive(Deserialize, PartialEq, Serialize)]
pub(crate) struct AgentProfile {
    pub id: String,
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

#[derive(Serialize)]
pub struct DesktopAgent {
    id: String,
    name: String,
    command: String,
    args: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopAgentSettings {
    agents: Vec<DesktopAgent>,
}

#[derive(Deserialize)]
pub struct CustomAgentInput {
    name: String,
    command: String,
    args: Vec<String>,
}

fn data_directory(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    if cfg!(debug_assertions) {
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
        return Ok(std::env::var("WEIBO_IM_DATA_DIR")
            .ok()
            .filter(|value| !value.trim().is_empty())
            .map_or_else(|| source.join(".local"), |value| source.join(value.trim())));
    }
    app.path()
        .app_data_dir()
        .map_err(|_| "无法定位 Weibo IM 的数据目录。".into())
}

fn read_settings(directory: &Path) -> Result<AgentSettings, String> {
    let file = directory.join(SETTINGS_FILE);
    match fs::metadata(&file) {
        Ok(metadata) if metadata.len() <= MAX_FILE_BYTES => {}
        Ok(_) => return Err("Agent 配置文件过大。".into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Ok(AgentSettings::default())
        }
        Err(_) => return Err("无法读取 Agent 配置文件。".into()),
    }
    let bytes = fs::read(file).map_err(|_| "无法读取 Agent 配置文件。")?;
    let settings: AgentSettings =
        serde_json::from_slice(&bytes).map_err(|_| "Agent 配置文件格式无效。")?;
    if settings.version != SETTINGS_VERSION {
        return Err("当前 App 无法读取这个版本的 Agent 配置。".into());
    }
    Ok(settings)
}

fn update_settings(
    directory: &Path,
    apply: impl FnOnce(&mut AgentSettings) -> Result<bool, String>,
) -> Result<(), String> {
    let _write = SETTINGS_WRITE
        .lock()
        .map_err(|_| "Agent 配置正在恢复，请重启 App。")?;
    let mut settings = read_settings(directory)?;
    if !apply(&mut settings)? {
        return Ok(());
    }
    let bytes = serde_json::to_vec_pretty(&settings).map_err(|_| "无法生成 Agent 配置。")?;
    if settings.agents.len() > MAX_PROFILES || bytes.len() as u64 > MAX_FILE_BYTES {
        return Err("Agent 配置已达到容量上限，请先移除不用的条目。".into());
    }
    fs::create_dir_all(directory).map_err(|_| "无法创建 Agent 配置目录。")?;
    let mut temporary =
        NamedTempFile::new_in(directory).map_err(|_| "无法创建临时 Agent 配置文件。")?;
    temporary
        .write_all(&bytes)
        .and_then(|()| temporary.as_file().sync_all())
        .map_err(|_| "无法写入 Agent 配置。")?;
    temporary
        .persist(directory.join(SETTINGS_FILE))
        .map_err(|_| "无法保存 Agent 配置。")?;
    Ok(())
}

fn is_profile_id(id: &str) -> bool {
    id.len() <= 80
        && id
            .strip_prefix("registry-")
            .or_else(|| id.strip_prefix("custom-"))
            .is_some_and(is_identifier)
}

pub(crate) fn is_identifier(value: &str) -> bool {
    let mut bytes = value.bytes();
    bytes
        .next()
        .is_some_and(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        && bytes.all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || b"._-".contains(&byte)
        })
}

pub(crate) fn valid_args(args: &[String]) -> bool {
    args.len() <= 96
        && args
            .iter()
            .all(|arg| arg.len() <= 8192 && !arg.contains('\0'))
}

pub(crate) fn executable(path: &Path) -> bool {
    let Ok(metadata) = fs::metadata(path) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.is_file() && metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        metadata.is_file()
    }
}

fn clean_command(input: &str) -> Result<String, String> {
    let command = input.trim();
    if command.is_empty() || command.len() > 4096 || command.chars().any(char::is_control) {
        return Err("请填写一个可执行文件名或绝对路径。".into());
    }
    if let Some(suffix) = command.strip_prefix("~/") {
        let home = std::env::var(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
            .map_err(|_| "无法定位用户目录，请填写绝对路径。")?;
        return Ok(Path::new(&home).join(suffix).to_string_lossy().into_owned());
    }
    let mut bytes = command.bytes();
    let bare_name = bytes
        .next()
        .is_some_and(|byte| byte.is_ascii_alphanumeric())
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || b"._+-".contains(&byte));
    if Path::new(command).is_absolute() || bare_name {
        return Ok(command.to_owned());
    }
    Err("命令栏只填写可执行文件，参数请单独填写。".into())
}

fn commit_profile(
    directory: &Path,
    previous: Option<&AgentProfile>,
    profile: AgentProfile,
) -> Result<(), String> {
    update_settings(directory, |settings| {
        let index = settings
            .agents
            .iter()
            .position(|agent| agent.id == profile.id);
        let current = index.map(|index| &settings.agents[index]);
        if current == Some(&profile) {
            return Ok(false);
        }
        if current != previous {
            return Err("Agent 配置在安装期间已变更，请刷新后重试。".into());
        }
        if let Some(index) = index {
            settings.agents[index] = profile;
        } else {
            settings.agents.push(profile);
        }
        Ok(true)
    })
}

fn remove_profile(directory: &Path, id: &str) -> Result<(), String> {
    update_settings(directory, |settings| {
        let Some(index) = settings.agents.iter().position(|profile| profile.id == id) else {
            return Ok(false);
        };
        settings.agents.remove(index);
        Ok(true)
    })
}

#[tauri::command]
pub fn get_agent_settings(app: tauri::AppHandle) -> Result<DesktopAgentSettings, String> {
    let settings = read_settings(&data_directory(&app)?)?;
    let agents = settings
        .agents
        .into_iter()
        .map(|profile| DesktopAgent {
            id: profile.id,
            name: profile.name,
            command: profile.command,
            args: profile.args,
            version: profile.version,
        })
        .collect();
    Ok(DesktopAgentSettings { agents })
}

#[tauri::command]
pub fn save_custom_agent(app: tauri::AppHandle, input: CustomAgentInput) -> Result<(), String> {
    let name = input.name.trim();
    if name.is_empty() || name.len() > 160 || name.chars().any(char::is_control) {
        return Err("请填写有效的 Agent 名称。".into());
    }
    if !valid_args(&input.args) {
        return Err("参数过长，或包含无效字符。".into());
    }
    let command = clean_command(&input.command)?;
    if Path::new(&command).is_absolute() && !executable(Path::new(&command)) {
        return Err("指定的 Agent 路径不存在或无法执行。".into());
    }
    commit_profile(
        &data_directory(&app)?,
        None,
        AgentProfile {
            id: format!("custom-{}", Uuid::new_v4().simple()),
            name: name.to_owned(),
            command,
            args: input.args,
            env: BTreeMap::new(),
            version: None,
        },
    )
}

#[tauri::command]
pub fn remove_desktop_agent(app: tauri::AppHandle, id: String) -> Result<(), String> {
    if !is_profile_id(&id) {
        return Err("只能移除已添加的 Agent。".into());
    }
    remove_profile(&data_directory(&app)?, &id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_profile(version: &str) -> AgentProfile {
        AgentProfile {
            id: "registry-example".to_owned(),
            name: "Example".to_owned(),
            command: "/bin/echo".to_owned(),
            args: vec!["one argument with spaces".to_owned()],
            env: BTreeMap::new(),
            version: Some(version.to_owned()),
        }
    }

    #[test]
    fn edits_preserve_profile_arguments() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path();
        commit_profile(path, None, make_profile("1.0.0")).unwrap();
        let previous = read_settings(path).unwrap().agents.pop().unwrap();
        commit_profile(path, Some(&previous), make_profile("2.0.0")).unwrap();
        let saved = read_settings(path).unwrap();
        assert_eq!(saved.version, SETTINGS_VERSION);
        assert_eq!(saved.agents.len(), 1);
        assert_eq!(saved.agents[0].version.as_deref(), Some("2.0.0"));
        assert_eq!(saved.agents[0].args, ["one argument with spaces"]);
    }

    #[test]
    fn registry_update_cannot_restore_an_agent_removed_during_download() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path();
        remove_profile(path, "registry-example").unwrap();
        assert!(!path.join(SETTINGS_FILE).exists());

        commit_profile(path, None, make_profile("1.0.0")).unwrap();
        let previous = read_settings(path).unwrap().agents.pop().unwrap();
        remove_profile(path, &previous.id).unwrap();
        assert!(commit_profile(path, Some(&previous), make_profile("2.0.0")).is_err());
        assert!(read_settings(path).unwrap().agents.is_empty());
    }

    #[test]
    fn rejects_shell_command_composition_in_the_executable_field() {
        assert_eq!(clean_command(" example-acp ").unwrap(), "example-acp");
        let absolute = std::env::temp_dir().join("Example App").join("agent");
        let absolute = absolute.to_str().unwrap();
        assert_eq!(clean_command(absolute).unwrap(), absolute);
        assert!(clean_command("example-acp --stdio").is_err());
        assert!(clean_command("../agent").is_err());
    }
}
