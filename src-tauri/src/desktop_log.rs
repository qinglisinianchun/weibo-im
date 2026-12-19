use std::{
    fs, io,
    path::{Path, PathBuf},
};
use tauri::Manager;

struct NoCurrentLog;

pub fn current_directory(app: &tauri::AppHandle) -> Result<PathBuf, &'static str> {
    if app.try_state::<NoCurrentLog>().is_some() {
        return Err("missing");
    }
    app.path().app_data_dir().map_err(|_| "unavailable")
}

pub fn rotate(data: &Path) -> io::Result<fs::File> {
    let path = data.join("desktop.log");
    match path.symlink_metadata() {
        Ok(meta) if meta.is_file() => fs::rename(&path, data.join("desktop.previous.log"))?,
        Ok(_) => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "expected a log file",
            ))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    fs::OpenOptions::new()
        .create_new(true)
        .append(true)
        .open(path)
}

pub fn start(app: &tauri::AppHandle, data: &Path) -> Option<fs::File> {
    match rotate(data) {
        Ok(log) => Some(log),
        Err(error) => {
            // A viewer may deny rename/delete sharing on Windows. Leave that file
            // untouched and prevent other diagnostic writers from appending to it.
            eprintln!("No desktop log for this launch: {error}");
            app.manage(NoCurrentLog);
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_rotation_preserves_the_last_log_and_its_timestamp() {
        let temp = tempfile::tempdir().unwrap();
        let current = temp.path().join("desktop.log");
        fs::write(&current, b"earlier failure").unwrap();
        let modified = current.metadata().unwrap().modified().unwrap();
        fs::create_dir(temp.path().join("desktop.previous.log")).unwrap();
        assert!(rotate(temp.path()).is_err());
        assert_eq!(fs::read(&current).unwrap(), b"earlier failure");
        assert_eq!(current.metadata().unwrap().modified().unwrap(), modified);
    }
}
