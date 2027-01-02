use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;

fn default_dir_for(leaf: &str) -> String {
    let downloads = dirs::download_dir().unwrap_or_else(|| PathBuf::from("."));
    downloads.join("Requiem").join(leaf).to_string_lossy().to_string()
}

fn default_voice_studio_dir() -> String {
    default_dir_for("VoiceStudio")
}

fn default_captions_dir() -> String {
    default_dir_for("Captions")
}

fn default_analyzer_dir() -> String {
    default_dir_for("Analysis")
}

fn default_bg_remover_dir() -> String {
    default_dir_for("Matting")
}

fn default_auto_cut_dir() -> String {
    default_dir_for("AutoCut")
}

fn default_svfi_dir() -> String {
    default_dir_for("Interpolation")
}

fn default_patcher_dir() -> String {
    default_dir_for("Patcher")
}

fn default_encoder_dir() -> String {
    default_dir_for("Encoder")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DownloaderPreferences {
    pub quality: String,
    pub format: String,
    pub default_video_format: String,
    pub default_audio_format: String,
    pub no_watermark: bool,
    pub clip_trim: bool,
    pub trim_start: String,
    pub trim_end: String,
    pub clipboard_watch: bool,
    pub show_log: bool,
}

impl Default for DownloaderPreferences {
    fn default() -> Self {
        Self {
            quality: "lossless".into(),
            format: "mp4".into(),
            default_video_format: "mp4".into(),
            default_audio_format: "wav".into(),
            no_watermark: true,
            clip_trim: false,
            trim_start: "00:00".into(),
            trim_end: "00:15".into(),
            clipboard_watch: false,
            show_log: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VocalRemoverPreferences {
    pub model: String,
    pub format: String,
    pub output_mode: String,
    pub show_log: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConverterPreferences {
    pub preset: String,
    pub resolution: String,
    pub fps: String,
    pub show_log: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipperPreferences {
    pub mode: String,
    pub speed: String,
    pub audio_mode: String,
    pub show_log: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct VoiceStudioPreferences {
    pub mode: String,
    pub format: String,
    pub speed: f64,
    pub steps: u32,
    pub neural_voice: String,
    pub mux_mode: String,
    pub show_log: bool,
}

impl Default for VoiceStudioPreferences {
    fn default() -> Self {
        Self {
            mode: "clone".into(),
            format: "wav".into(),
            speed: 1.0,
            steps: 24,
            neural_voice: "en-US-AndrewMultilingualNeural".into(),
            mux_mode: "replace".into(),
            show_log: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CaptionsPreferences {
    pub model: String,
    pub language: String,
    pub format: String,
    pub style: String,
    pub words_per_line: u32,
    pub font_size: u32,
    pub accent_color: String,
    pub burn_video: bool,
    pub show_log: bool,
}

impl Default for CaptionsPreferences {
    fn default() -> Self {
        Self {
            model: "small".into(),
            language: "auto".into(),
            format: "ass".into(),
            style: "tiktok_pop".into(),
            words_per_line: 3,
            font_size: 68,
            accent_color: "#FFFFFF".into(),
            burn_video: false,
            show_log: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AnalyzerPreferences {
    pub mode: String,
    pub detector: String,
    pub threshold: f64,
    pub min_scene_len: f64,
    pub split_clips: bool,
    pub clip_mode: String,
    pub sensitivity: f64,
    pub show_log: bool,
}

impl Default for AnalyzerPreferences {
    fn default() -> Self {
        Self {
            mode: "scenes".into(),
            detector: "adaptive".into(),
            threshold: 27.0,
            min_scene_len: 0.4,
            split_clips: false,
            clip_mode: "lossless".into(),
            sensitivity: 0.6,
            show_log: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BgRemoverPreferences {
    pub model: String,
    pub output_format: String,
    pub show_log: bool,
}

impl Default for BgRemoverPreferences {
    fn default() -> Self {
        Self {
            model: "isnet-anime".into(),
            output_format: "prores_4444".into(),
            show_log: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AutoCutPreferences {
    pub threshold: String,
    pub margin: String,
    pub silent_speed: String,
    pub export_format: String,
    pub show_log: bool,
}

impl Default for AutoCutPreferences {
    fn default() -> Self {
        Self {
            threshold: "4%".into(),
            margin: "0.2s".into(),
            silent_speed: "99999".into(),
            export_format: "mp4".into(),
            show_log: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SvfiPreferences {
    pub model: String,
    pub fps_mode: String,
    pub factor: u32,
    pub target_fps: f64,
    pub encoder: String,
    pub ten_bit: bool,
    pub scene_guard: bool,
    pub scene_sensitivity: String,
    pub smoothness_mode: String,
    pub dedup_enabled: bool,
    pub dedup_threshold: f64,
    pub flow_scale: String,
    pub temporal_tta: bool,
    pub spatial_tta: bool,
    pub deblock: bool,
    pub cas_sharpen: bool,
    pub detail_enhance: bool,
    pub remove_captions: bool,
    pub keep_audio: bool,
    pub safe_fps_cap: bool,
    pub show_log: bool,
}

impl Default for SvfiPreferences {
    fn default() -> Self {
        Self {
            model: "rife-v4.26".into(),
            fps_mode: "multiplier".into(),
            factor: 4,
            target_fps: 240.0,
            encoder: "h264_hw".into(),
            ten_bit: false,
            scene_guard: true,
            scene_sensitivity: "balanced".into(),
            smoothness_mode: "off".into(),
            dedup_enabled: false,
            dedup_threshold: 1.5,
            flow_scale: "auto".into(),
            temporal_tta: true,
            spatial_tta: false,
            deblock: false,
            cas_sharpen: false,
            detail_enhance: false,
            remove_captions: false,
            keep_audio: true,
            safe_fps_cap: true,
            show_log: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PatcherPreferences {
    pub mode: String,
    pub hdr_strength: String,
    pub show_log: bool,
}

impl Default for PatcherPreferences {
    fn default() -> Self {
        Self {
            mode: "no_compression".into(),
            hdr_strength: "natural".into(),
            show_log: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EncoderResolutionPreset {
    pub rate_mode: String,
    pub crf: f64,
    pub bitrate_kbps: u32,
}

impl Default for EncoderResolutionPreset {
    fn default() -> Self {
        Self {
            rate_mode: "crf".into(),
            crf: 15.0,
            bitrate_kbps: 9000,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EncoderPreferences {
    pub preset: String,
    pub resolution: String,
    pub rate_mode: String,
    pub crf: f64,
    pub bitrate_mbps: f64,
    pub bitrate_kbps: u32,
    #[serde(default = "default_true")]
    pub multi_pass: bool,
    #[serde(default = "default_true")]
    pub turbo_pass: bool,
    #[serde(default)]
    pub vbv_maxrate_kbps: u32,
    pub preset_1080p: EncoderResolutionPreset,
    pub preset_4k: EncoderResolutionPreset,
}

impl Default for EncoderPreferences {
    fn default() -> Self {
        Self {
            preset: String::new(),
            resolution: "1080p".into(),
            rate_mode: "crf".into(),
            crf: 15.0,
            bitrate_mbps: 15.0,
            bitrate_kbps: 15000,
            multi_pass: true,
            turbo_pass: true,
            vbv_maxrate_kbps: 0,
            preset_1080p: EncoderResolutionPreset {
                rate_mode: "crf".into(),
                crf: 15.0,
                bitrate_kbps: 15000,
            },
            preset_4k: EncoderResolutionPreset {
                rate_mode: "crf".into(),
                crf: 15.0,
                bitrate_kbps: 15000,
            },
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiPreferences {
    pub active_view: String,
    pub downloader: DownloaderPreferences,
    pub vocal_remover: VocalRemoverPreferences,
    #[serde(default)]
    pub svfi: SvfiPreferences,
    #[serde(default)]
    pub patcher: PatcherPreferences,
    #[serde(default)]
    pub encoder: EncoderPreferences,
    pub converter: ConverterPreferences,
    pub clipper: ClipperPreferences,
    #[serde(default)]
    pub voice_studio: VoiceStudioPreferences,
    #[serde(default)]
    pub captions: CaptionsPreferences,
    #[serde(default)]
    pub analyzer: AnalyzerPreferences,
    #[serde(default)]
    pub bg_remover: BgRemoverPreferences,
    #[serde(default)]
    pub auto_cut: AutoCutPreferences,
    pub queue_filter: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub video_download_dir: String,
    pub audio_download_dir: String,
    #[serde(default = "default_svfi_dir")]
    pub svfi_dir: String,
    #[serde(default = "default_patcher_dir")]
    pub patcher_dir: String,
    #[serde(default = "default_encoder_dir")]
    pub encoder_dir: String,
    pub separation_dir: String,
    pub converter_dir: String,
    pub clipper_dir: String,
    #[serde(default = "default_voice_studio_dir")]
    pub voice_studio_dir: String,
    #[serde(default = "default_captions_dir")]
    pub captions_dir: String,
    #[serde(default = "default_analyzer_dir")]
    pub analyzer_dir: String,
    #[serde(default = "default_bg_remover_dir")]
    pub bg_remover_dir: String,
    #[serde(default = "default_auto_cut_dir")]
    pub auto_cut_dir: String,
    pub gpu_mode: String,
    pub auto_unload_worker: bool,
    pub cookie_browser: String,
    pub open_folder_on_finish: bool,
    pub ui_preferences: UiPreferences,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaInspectResult {
    pub url: String,
    pub title: String,
    pub uploader: String,
    pub extractor: String,
    pub duration: Option<f64>,
    pub duration_text: String,
    pub thumbnail: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub fps: Option<f64>,
    pub vcodec: Option<String>,
    pub acodec: Option<String>,
    pub filesize_approx: Option<u64>,
    pub is_playlist: bool,
    pub playlist_count: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadRequest {
    pub id: String,
    pub url: String,
    pub title: Option<String>,
    pub thumbnail: Option<String>,
    pub extractor: Option<String>,
    pub quality: String,
    pub format: String,
    pub no_watermark: bool,
    pub clip_trim: bool,
    pub trim_start: String,
    pub trim_end: String,
    pub output_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeparationRequest {
    pub id: String,
    pub input_path: String,
    pub model: String,
    pub format: String,
    pub output_mode: String,
    pub output_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConvertRequest {
    pub id: String,
    pub input_path: String,
    pub preset: String,
    pub resolution: String,
    pub fps: String,
    pub output_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipRequest {
    pub id: String,
    pub input_path: String,
    pub trim_start: String,
    pub trim_end: String,
    pub mode: String,
    pub speed: String,
    pub audio_mode: String,
    pub replace_audio_path: Option<String>,
    pub output_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SvfiRequest {
    pub id: String,
    pub input_path: String,
    pub clip_name: String,
    pub model: String,
    #[serde(default = "default_fps_mode")]
    pub fps_mode: String,
    pub factor: u32,
    #[serde(default = "default_target_fps")]
    pub target_fps: f64,
    pub encoder: String,
    pub ten_bit: bool,
    pub scene_guard: bool,
    #[serde(default = "default_scene_sens")]
    pub scene_sensitivity: String,
    pub dedup_enabled: bool,
    pub dedup_threshold: f64,
    #[serde(default = "default_flow_scale")]
    pub flow_scale: String,
    #[serde(default = "default_true")]
    pub temporal_tta: bool,
    pub spatial_tta: bool,
    #[serde(default)]
    pub deblock: bool,
    #[serde(default)]
    pub cas_sharpen: bool,
    #[serde(default = "default_true")]
    pub detail_enhance: bool,
    #[serde(default)]
    pub remove_captions: bool,
    pub keep_audio: bool,
    pub safe_fps_cap: bool,
    pub trim_enabled: bool,
    pub trim_start: String,
    pub trim_end: String,
    pub output_dir: Option<String>,
}

fn default_fps_mode() -> String { "multiplier".into() }
fn default_target_fps() -> f64 { 240.0 }
fn default_scene_sens() -> String { "balanced".into() }
fn default_flow_scale() -> String { "auto".into() }
fn default_true() -> bool { true }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatcherRequest {
    pub id: String,
    pub input_path: String,
    #[serde(default)]
    pub clip_name: String,
    pub mode: String,
    #[serde(default = "default_hdr_strength")]
    pub hdr_strength: String,
    pub output_dir: Option<String>,
}

fn default_hdr_strength() -> String { "natural".into() }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncoderRequest {
    pub id: String,
    pub input_path: String,
    #[serde(default)]
    pub clip_name: String,
    #[serde(default)]
    pub preset: String,
    pub resolution: String,
    pub rate_mode: String,
    pub crf: f64,
    #[serde(default)]
    pub bitrate_mbps: f64,
    #[serde(default)]
    pub bitrate_kbps: u32,
    #[serde(default = "default_true")]
    pub multi_pass: bool,
    #[serde(default = "default_true")]
    pub turbo_pass: bool,
    #[serde(default)]
    pub vbv_maxrate_kbps: u32,
    pub output_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceStudioRequest {
    pub id: String,
    pub text: String,
    pub mode: String,
    pub ref_audio: Option<String>,
    pub ref_text: Option<String>,
    pub instruct: Option<String>,
    pub neural_voice: Option<String>,
    pub speed: f64,
    pub steps: u32,
    pub format: String,
    pub out_name: Option<String>,
    pub save_voice_name: Option<String>,
    pub mux_video: Option<String>,
    pub mux_mode: Option<String>,
    pub output_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptionsRequest {
    pub id: String,
    pub input_path: String,
    pub model: String,
    pub language: String,
    pub format: String,
    pub style: String,
    pub words_per_line: u32,
    pub font_size: u32,
    pub accent_color: String,
    pub burn_video: bool,
    pub output_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalyzerRequest {
    pub id: String,
    pub input_path: String,
    pub mode: String,
    pub detector: String,
    pub threshold: f64,
    pub min_scene_len: f64,
    pub split_clips: bool,
    pub clip_mode: String,
    pub sensitivity: f64,
    pub output_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BgRemoverRequest {
    pub id: String,
    pub input_path: String,
    pub model: String,
    pub output_format: String,
    pub trim_start: Option<String>,
    pub trim_end: Option<String>,
    pub output_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoCutRequest {
    pub id: String,
    pub input_path: String,
    pub threshold: String,
    pub margin: String,
    pub silent_speed: String,
    pub export_format: String,
    pub output_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceProfile {
    pub id: String,
    pub name: String,
    pub audio_path: String,
    pub ref_text: String,
    pub created_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaProbeResult {
    pub path: String,
    pub file_name: String,
    pub is_video: bool,
    pub duration: f64,
    pub sample_rate: u32,
    pub channels: u32,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub fps: Option<f64>,
    pub codec: String,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioWaveformData {
    pub duration_sec: f64,
    pub peaks: Vec<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueJob {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub subtitle: String,
    pub status: String,
    pub progress: f64,
    pub stage: String,
    pub speed: Option<String>,
    pub eta: Option<String>,
    pub size_text: Option<String>,
    pub thumbnail: Option<String>,
    pub output_path: Option<String>,
    pub output_dir: Option<String>,
    pub vocals_path: Option<String>,
    pub instrumental_path: Option<String>,
    pub source_input_path: Option<String>,
    #[serde(default)]
    pub source_url: Option<String>,
    #[serde(default)]
    pub download_quality: Option<String>,
    #[serde(default)]
    pub download_format: Option<String>,
    #[serde(default)]
    pub extra_json: Option<String>,
    pub error: Option<String>,
    pub logs: Vec<String>,
    pub created_at: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobEvent {
    pub id: String,
    pub kind: String,
    pub status: String,
    pub progress: Option<f64>,
    pub stage: Option<String>,
    pub speed: Option<String>,
    pub eta: Option<String>,
    pub size_text: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub thumbnail: Option<String>,
    #[serde(default)]
    pub extractor: Option<String>,
    pub output_path: Option<String>,
    pub output_dir: Option<String>,
    pub vocals_path: Option<String>,
    pub instrumental_path: Option<String>,
    #[serde(default)]
    pub extra_json: Option<String>,
    pub error: Option<String>,
    pub log_line: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BinaryInfo {
    pub ready: bool,
    pub version: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiEngineInfo {
    pub ready: bool,
    pub version: String,
    pub backend: String,
    pub python_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineStatus {
    pub yt_dlp: BinaryInfo,
    pub ffmpeg: BinaryInfo,
    pub ai_engine: AiEngineInfo,
    pub gpu_name: String,
    pub nvenc_ready: bool,
    pub rife_ready: bool,
    pub rife_models: Vec<String>,
    pub cached_models: HashMap<String, bool>,
}
