use crate::models::{
    AnalyzerPreferences, AppSettings, AutoCutPreferences, BgRemoverPreferences,
    CaptionsPreferences, ClipperPreferences, ConverterPreferences, DownloaderPreferences,
    EncoderPreferences, PatcherPreferences, QueueJob, SvfiPreferences, UiPreferences,
    VocalRemoverPreferences, VoiceStudioPreferences,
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
    let svfi_dir = root.join("Interpolation");
    let patcher_dir = root.join("Patcher");
    let encoder_dir = root.join("Encoder");
    let sep_dir = root.join("Vocals");
    let conv_dir = root.join("Converted");
    let clip_dir = root.join("Clips");
    let voice_dir = root.join("VoiceStudio");
    let cap_dir = root.join("Captions");
    let ana_dir = root.join("Analysis");
    let bg_dir = root.join("Matting");
    let ac_dir = root.join("AutoCut");

    AppSettings {
        video_download_dir: video_dir.to_string_lossy().to_string(),
        audio_download_dir: audio_dir.to_string_lossy().to_string(),
        svfi_dir: svfi_dir.to_string_lossy().to_string(),
        patcher_dir: patcher_dir.to_string_lossy().to_string(),
        encoder_dir: encoder_dir.to_string_lossy().to_string(),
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
            downloader: DownloaderPreferences::default(),
            vocal_remover: VocalRemoverPreferences {
                model: "mel_band_roformer".into(),
                format: "wav".into(),
                output_mode: "both".into(),
                show_log: false,
            },
            svfi: SvfiPreferences::default(),
            patcher: PatcherPreferences::default(),
            encoder: EncoderPreferences::default(),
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
                    return parsed;
                }
            }
        }
    }
    let _ = save_settings(def.clone());
    def
}

pub fn save_settings(next: AppSettings) -> AppSettings {
    if let Ok(json) = serde_json::to_string_pretty(&next) {
        let _ = std::fs::write(settings_path(), json);
    }
    next
}

pub fn reset_preferences(current: AppSettings) -> AppSettings {
    let mut def = default_settings();
    def.video_download_dir = current.video_download_dir;
    def.audio_download_dir = current.audio_download_dir;
    def.svfi_dir = current.svfi_dir;
    def.patcher_dir = current.patcher_dir;
    def.encoder_dir = current.encoder_dir;
    def.separation_dir = current.separation_dir;
    def.converter_dir = current.converter_dir;
    def.clipper_dir = current.clipper_dir;
    def.voice_studio_dir = current.voice_studio_dir;
    def.captions_dir = current.captions_dir;
    def.analyzer_dir = current.analyzer_dir;
    def.bg_remover_dir = current.bg_remover_dir;
    def.auto_cut_dir = current.auto_cut_dir;
    def.ui_preferences.active_view = current.ui_preferences.active_view;
    save_settings(def)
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
        assert!(!parsed.ui_preferences.svfi.detail_enhance);
        assert_eq!(parsed.ui_preferences.encoder.preset_1080p.crf, 12);
        assert_eq!(parsed.ui_preferences.encoder.preset_1080p.bitrate_kbps, 9000);
        assert_eq!(parsed.ui_preferences.encoder.preset_4k.crf, 19);
        assert_eq!(parsed.ui_preferences.encoder.preset_4k.bitrate_kbps, 25000);
        assert_eq!(parsed.ui_preferences.downloader.default_video_format, "mp4");
        assert_eq!(parsed.ui_preferences.downloader.default_audio_format, "wav");
    }
}
