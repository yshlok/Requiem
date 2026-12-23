use crate::models::{
    AnalyzerPreferences, AppSettings, AutoCutPreferences, BgRemoverPreferences,
    CaptionsPreferences, ClipperPreferences, ConverterPreferences, DownloaderPreferences,
    QueueJob, SvfiPreferences, UiPreferences, VocalRemoverPreferences, VoiceStudioPreferences,
};
use std::path::PathBuf;

fn app_data_dir() -> PathBuf {
    let base = dirs::data_dir().unwrap_or_else(|| PathBuf::from("."));
    let dir = base.join("Requiem");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn settings_path() -> PathBuf {
    app_data_dir().join("requiem-settings.json")
}

fn history_path() -> PathBuf {
    app_data_dir().join("requiem-history.json")
}

pub fn voices_dir() -> PathBuf {
    let d = app_data_dir().join("voices");
    let _ = std::fs::create_dir_all(&d);
    d
}

pub fn default_settings() -> AppSettings {
    let downloads = dirs::download_dir().unwrap_or_else(|| PathBuf::from("."));
    let root = downloads.join("Requiem");
    let video_dir = root.join("Videos");
    let audio_dir = root.join("Audio");
    let svfi_dir = root.join("SVFI");
    let sep_dir = root.join("Vocals");
    let conv_dir = root.join("Converted");
    let clip_dir = root.join("Clips");
    let voice_dir = root.join("VoiceStudio");
    let cap_dir = root.join("Captions");
    let ana_dir = root.join("Analysis");
    let bg_dir = root.join("Matting");
    let ac_dir = root.join("AutoCut");

    for d in [
        &video_dir, &audio_dir, &svfi_dir, &sep_dir, &conv_dir, &clip_dir,
        &voice_dir, &cap_dir, &ana_dir, &bg_dir, &ac_dir,
    ] {
        let _ = std::fs::create_dir_all(d);
    }

    AppSettings {
        video_download_dir: video_dir.to_string_lossy().to_string(),
        audio_download_dir: audio_dir.to_string_lossy().to_string(),
        svfi_dir: svfi_dir.to_string_lossy().to_string(),
        separation_dir: sep_dir.to_string_lossy().to_string(),
        converter_dir: conv_dir.to_string_lossy().to_string(),
        clipper_dir: clip_dir.to_string_lossy().to_string(),
        voice_studio_dir: voice_dir.to_string_lossy().to_string(),
        captions_dir: cap_dir.to_string_lossy().to_string(),
        analyzer_dir: ana_dir.to_string_lossy().to_string(),
        bg_remover_dir: bg_dir.to_string_lossy().to_string(),
        auto_cut_dir: ac_dir.to_string_lossy().to_string(),
        gpu_mode: "auto".into(),
        auto_unload_worker: true,
        cookie_browser: "none".into(),
        open_folder_on_finish: false,
        ui_preferences: UiPreferences {
            active_view: "downloader".into(),
            downloader: DownloaderPreferences {
                quality: "lossless".into(),
                format: "mp4".into(),
                no_watermark: true,
                clip_trim: false,
                trim_start: "00:00".into(),
                trim_end: "00:15".into(),
                clipboard_watch: false,
                show_log: false,
            },
            vocal_remover: VocalRemoverPreferences {
                model: "mel_band_roformer".into(),
                format: "wav".into(),
                output_mode: "both".into(),
                show_log: false,
            },
            svfi: SvfiPreferences::default(),
            converter: ConverterPreferences {
                preset: "mp4_h264".into(),
                resolution: "original".into(),
                fps: "original".into(),
                show_log: false,
            },
            clipper: ClipperPreferences {
                mode: "lossless".into(),
                speed: "1".into(),
                audio_mode: "keep".into(),
                show_log: false,
            },
            voice_studio: VoiceStudioPreferences::default(),
            captions: CaptionsPreferences::default(),
            analyzer: AnalyzerPreferences::default(),
            bg_remover: BgRemoverPreferences::default(),
            auto_cut: AutoCutPreferences::default(),
            queue_filter: "all".into(),
        },
    }
}

fn merge_defaults(target: &mut serde_json::Value, defaults: &serde_json::Value) {
    if let (Some(t_obj), Some(d_obj)) = (target.as_object_mut(), defaults.as_object()) {
        for (k, v) in d_obj {
            if !t_obj.contains_key(k) {
                t_obj.insert(k.clone(), v.clone());
            } else if v.is_object() {
                if let Some(sub) = t_obj.get_mut(k) {
                    merge_defaults(sub, v);
                }
            }
        }
    }
}

pub fn load_settings() -> AppSettings {
    let def = default_settings();
    let p = settings_path();
    if let Ok(raw) = std::fs::read_to_string(&p) {
        if let Ok(mut val) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Ok(def_val) = serde_json::to_value(&def) {
                merge_defaults(&mut val, &def_val);
                if let Ok(parsed) = serde_json::from_value::<AppSettings>(val) {
                    for d in [
                        &parsed.video_download_dir,
                        &parsed.audio_download_dir,
                        &parsed.svfi_dir,
                        &parsed.separation_dir,
                        &parsed.converter_dir,
                        &parsed.clipper_dir,
                        &parsed.voice_studio_dir,
                        &parsed.captions_dir,
                        &parsed.analyzer_dir,
                        &parsed.bg_remover_dir,
                        &parsed.auto_cut_dir,
                    ] {
                        let _ = std::fs::create_dir_all(d);
                    }
                    return parsed;
                }
            }
        }
    }
    let _ = save_settings(def.clone());
    def
}

pub fn save_settings(next: AppSettings) -> AppSettings {
    for d in [
        &next.video_download_dir,
        &next.audio_download_dir,
        &next.svfi_dir,
        &next.separation_dir,
        &next.converter_dir,
        &next.clipper_dir,
        &next.voice_studio_dir,
        &next.captions_dir,
        &next.analyzer_dir,
        &next.bg_remover_dir,
        &next.auto_cut_dir,
    ] {
        let _ = std::fs::create_dir_all(d);
    }
    if let Ok(json) = serde_json::to_string_pretty(&next) {
        let _ = std::fs::write(settings_path(), json);
    }
    next
}

pub fn load_history() -> Vec<QueueJob> {
    let p = history_path();
    if let Ok(raw) = std::fs::read_to_string(&p) {
        if let Ok(list) = serde_json::from_str::<Vec<QueueJob>>(&raw) {
            return list
                .into_iter()
                .filter(|j| j.status == "completed" || j.status == "failed" || j.status == "cancelled")
                .take(100)
                .collect();
        }
    }
    Vec::new()
}

pub fn save_history(jobs: Vec<QueueJob>) {
    let filtered: Vec<QueueJob> = jobs
        .into_iter()
        .filter(|j| j.status == "completed" || j.status == "failed" || j.status == "cancelled")
        .take(100)
        .collect();
    if let Ok(json) = serde_json::to_string_pretty(&filtered) {
        let _ = std::fs::write(history_path(), json);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merge_defaults_preserves_user_fields_and_adds_new_keys() {
        let mut user_val = serde_json::json!({
            "svfiDir": "D:\\Custom\\SVFI",
            "uiPreferences": {
                "activeView": "svfi",
                "svfi": {
                    "factor": 8
                }
            }
        });
        let def_val = serde_json::to_value(default_settings()).expect("serialize default settings");
        merge_defaults(&mut user_val, &def_val);

        let parsed: AppSettings =
            serde_json::from_value(user_val).expect("deserialize merged settings");
        assert_eq!(parsed.svfi_dir, "D:\\Custom\\SVFI");
        assert_eq!(parsed.ui_preferences.active_view, "svfi");
        assert_eq!(parsed.ui_preferences.svfi.factor, 8);
        assert_eq!(parsed.ui_preferences.svfi.model, "rife-v4.26");
        assert!(parsed.ui_preferences.svfi.detail_enhance);
    }
}
