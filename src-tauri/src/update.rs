use serde::Serialize;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, State};
use tauri_plugin_updater::{Update, UpdaterExt};

#[derive(Default)]
pub struct PendingUpdate(Mutex<Option<Update>>);

#[derive(Serialize)]
pub struct Release {
    version: String,
    notes: Option<String>,
}

#[tauri::command]
pub async fn check_desktop_update(
    app: AppHandle,
    pending: State<'_, PendingUpdate>,
) -> Result<Option<Release>, String> {
    let updater = app
        .updater_builder()
        .build()
        .map_err(|_| "更新配置不可用")?;
    let update = tokio::time::timeout(Duration::from_secs(25), updater.check())
        .await
        .map_err(|_| "检查更新超时，请稍后重试")?
        .map_err(|_| "暂时无法读取更新信息，请稍后重试")?;
    let release = update.as_ref().map(|item| Release {
        version: item.version.clone(),
        notes: item.body.clone(),
    });
    *pending.0.lock().map_err(|_| "请重新检查更新")? = update;
    Ok(release)
}

#[tauri::command]
pub async fn install_desktop_update(
    app: AppHandle,
    pending: State<'_, PendingUpdate>,
    version: String,
) -> Result<(), String> {
    let update = {
        let mut slot = pending.0.lock().map_err(|_| "请重新检查更新")?;
        if slot.as_ref().map(|item| &item.version) != Some(&version) {
            return Err("请重新检查更新".into());
        }
        slot.take().ok_or("请重新检查更新")?
    };
    update
        .download_and_install(|_, _| {}, || {})
        .await
        .map_err(|_| "下载、签名校验或安装失败，请重新检查更新")?;
    app.request_restart();
    Ok(())
}
