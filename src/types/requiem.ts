export type AppView =
  | 'downloader'
  | 'svfi'
  | 'patcher'
  | 'encoder'
  | 'vocal-remover'
  | 'analyzer'
  | 'queue'
  | 'settings';

export type QualityPreset = 'lossless' | '2160' | '1440' | '1080' | '720' | 'audio';

export type DownloadFormat = 'mp4' | 'mov' | 'mkv' | 'webm' | 'wav' | 'flac' | 'm4a' | 'mp3';

export type CookieBrowser = 'none' | 'chrome' | 'edge' | 'firefox' | 'brave' | 'opera';

export type GpuMode = 'auto' | 'directml' | 'cuda' | 'cpu';

export type SeparationModelId = 'mel_band_roformer' | 'mdx_inst_hq' | 'htdemucs_ft';

export type SeparationFormat = 'wav' | 'mp3';

export type SeparationOutputMode = 'both' | 'vocals' | 'instrumental';

export type ConvertPreset = 'mp4_h264' | 'mp4_hevc' | 'prores' | 'wav' | 'mp3';

export type ConvertResolution = 'original' | '1080' | '720';

export type ConvertFps = 'original' | '60' | '30';

export type ClipMode = 'lossless' | 'accurate';

export type ClipSpeed = '0.5' | '0.75' | '1' | '1.25' | '1.5' | '2';

export type ClipAudioMode = 'keep' | 'mute' | 'replace';

export type VoiceMode = 'clone' | 'design' | 'auto' | 'neural';
export type VoiceFormat = 'wav' | 'mp3';
export type VoiceMuxMode = 'replace' | 'mix';

export type WhisperModelId = 'tiny' | 'base' | 'small' | 'medium' | 'large-v3-turbo';
export type CaptionFormat = 'ass' | 'srt' | 'vtt' | 'txt';
export type CaptionStyle = 'tiktok_pop' | 'karaoke_wipe' | 'minimal_mono' | 'cinema_sub';

export type AnalyzerMode = 'scenes' | 'beats' | 'both';
export type SceneDetector = 'adaptive' | 'content' | 'threshold';

export type BgRemoverModel = 'isnet-anime' | 'birefnet-general' | 'u2net_human_seg' | 'u2net';
export type BgOutputFormat = 'prores_4444' | 'webm_alpha' | 'green_screen' | 'alpha_matte' | 'png_seq';

export type AutoCutExport = 'mp4' | 'wav' | 'premiere' | 'resolve' | 'fcpx';

export type SvfiModelId =
  | 'rife-v4.26'
  | 'rife-v4.26-heavy'
  | 'rife-v4.22'
  | 'rife-v4.18'
  | 'rife-v4.22_lite'
  | 'rife-v4.13'
  | 'rife-v4.6';

export type SvfiFactor = 2 | 4 | 8 | 10 | 12;

export type SvfiFpsMode = 'multiplier' | 'target_fps';
export type SvfiSceneSensitivity = 'balanced' | 'strict' | 'relaxed';
export type SvfiSmoothnessMode = 'off' | 'light' | 'anime' | 'custom';
export type SvfiFlowScale = 'auto' | 'full' | 'half';

export type SvfiEncoder =
  | 'h264_hw'
  | 'hevc_hw'
  | 'avi_lossless'
  | 'prores_422_hq'
  | 'mov'
  | 'png_seq';

export interface SvfiPreferences {
  model: SvfiModelId;
  fpsMode: SvfiFpsMode;
  factor: SvfiFactor;
  targetFps: number;
  encoder: SvfiEncoder;
  tenBit: boolean;
  sceneGuard: boolean;
  sceneSensitivity: SvfiSceneSensitivity;
  smoothnessMode: SvfiSmoothnessMode;
  dedupEnabled: boolean;
  dedupThreshold: number;
  flowScale: SvfiFlowScale;
  temporalTta: boolean;
  spatialTta: boolean;
  deblock: boolean;
  casSharpen: boolean;
  detailEnhance: boolean;
  removeCaptions: boolean;
  keepAudio: boolean;
  safeFpsCap: boolean;
  showLog: boolean;
}

export type PatcherMode = 'no_compression' | 'hdr';
export type PatcherHdrStrength = 'natural' | 'vivid';

export interface PatcherPreferences {
  mode: PatcherMode;
  hdrStrength: PatcherHdrStrength;
  showLog: boolean;
}

export type EncoderPreset = 'xw_tt' | 'xw_ig' | 'custom' | '';
export type EncoderResolution = '1080p' | '4k';
export type EncoderRateMode = 'crf' | 'bitrate';

export interface EncoderResolutionPreset {
  rateMode: EncoderRateMode;
  crf: number;
  bitrateKbps: number;
}

export interface EncoderPreferences {
  preset: EncoderPreset;
  resolution: EncoderResolution;
  rateMode: EncoderRateMode;
  crf: number;
  bitrateMbps: number;
  bitrateKbps?: number;
  multiPass?: boolean;
  turboPass?: boolean;
  vbvMaxrateKbps?: number;
  preset1080p?: EncoderResolutionPreset;
  preset4k?: EncoderResolutionPreset;
}

export type QueueFilter = 'all' | 'active' | 'completed' | 'download' | 'svfi' | 'patcher' | 'encoder' | 'separation';

export interface DownloaderPreferences {
  quality: QualityPreset;
  format: DownloadFormat;
  defaultVideoFormat?: DownloadFormat;
  defaultAudioFormat?: DownloadFormat;
  noWatermark: boolean;
  clipTrim: boolean;
  trimStart: string;
  trimEnd: string;
  clipboardWatch: boolean;
  showLog: boolean;
}

export interface VocalRemoverPreferences {
  model: SeparationModelId;
  format: SeparationFormat;
  outputMode: SeparationOutputMode;
  showLog: boolean;
}

export interface ConverterPreferences {
  preset: ConvertPreset;
  resolution: ConvertResolution;
  fps: ConvertFps;
  showLog: boolean;
}

export interface ClipperPreferences {
  mode: ClipMode;
  speed: ClipSpeed;
  audioMode: ClipAudioMode;
  showLog: boolean;
}

export interface VoiceStudioPreferences {
  mode: VoiceMode;
  format: VoiceFormat;
  speed: number;
  steps: number;
  neuralVoice: string;
  muxMode: VoiceMuxMode;
  showLog: boolean;
}

export interface CaptionsPreferences {
  model: WhisperModelId;
  language: string;
  format: CaptionFormat;
  style: CaptionStyle;
  wordsPerLine: number;
  fontSize: number;
  accentColor: string;
  burnVideo: boolean;
  showLog: boolean;
}

export interface AnalyzerPreferences {
  mode: AnalyzerMode;
  detector: SceneDetector;
  threshold: number;
  minSceneLen: number;
  splitClips: boolean;
  clipMode: ClipMode;
  sensitivity: number;
  showLog: boolean;
}

export interface BgRemoverPreferences {
  model: BgRemoverModel;
  outputFormat: BgOutputFormat;
  showLog: boolean;
}

export interface AutoCutPreferences {
  threshold: string;
  margin: string;
  silentSpeed: string;
  exportFormat: AutoCutExport;
  showLog: boolean;
}

export interface UiPreferences {
  activeView: AppView;
  downloader: DownloaderPreferences;
  svfi: SvfiPreferences;
  patcher: PatcherPreferences;
  encoder: EncoderPreferences;
  vocalRemover: VocalRemoverPreferences;
  converter: ConverterPreferences;
  clipper: ClipperPreferences;
  voiceStudio: VoiceStudioPreferences;
  captions: CaptionsPreferences;
  analyzer: AnalyzerPreferences;
  bgRemover: BgRemoverPreferences;
  autoCut: AutoCutPreferences;
  queueFilter: QueueFilter;
}

export interface AppSettings {
  videoDownloadDir: string;
  audioDownloadDir: string;
  svfiDir: string;
  patcherDir: string;
  encoderDir: string;
  separationDir: string;
  converterDir: string;
  clipperDir: string;
  voiceStudioDir: string;
  captionsDir: string;
  analyzerDir: string;
  bgRemoverDir: string;
  autoCutDir: string;
  gpuMode: GpuMode;
  autoUnloadWorker: boolean;
  cookieBrowser: CookieBrowser;
  openFolderOnFinish: boolean;
  uiPreferences: UiPreferences;
}

export interface MediaInspectResult {
  url: string;
  title: string;
  uploader: string;
  extractor: string;
  duration: number | null;
  durationText: string;
  thumbnail: string | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  vcodec: string | null;
  acodec: string | null;
  filesizeApprox: number | null;
  isPlaylist: boolean;
  playlistCount: number | null;
}

export interface DownloadRequest {
  id: string;
  url: string;
  title?: string;
  thumbnail?: string | null;
  extractor?: string;
  quality: QualityPreset;
  format: DownloadFormat;
  noWatermark: boolean;
  clipTrim: boolean;
  trimStart: string;
  trimEnd: string;
  outputDir?: string;
}

export interface SeparationRequest {
  id: string;
  inputPath: string;
  model: SeparationModelId;
  format: SeparationFormat;
  outputMode: SeparationOutputMode;
  outputDir?: string;
}

export interface ConvertRequest {
  id: string;
  inputPath: string;
  preset: ConvertPreset;
  resolution: ConvertResolution;
  fps: ConvertFps;
  outputDir?: string;
}

export interface ClipRequest {
  id: string;
  inputPath: string;
  trimStart: string;
  trimEnd: string;
  mode: ClipMode;
  speed: ClipSpeed;
  audioMode: ClipAudioMode;
  replaceAudioPath?: string | null;
  outputDir?: string;
}

export interface VoiceStudioRequest {
  id: string;
  text: string;
  mode: VoiceMode;
  refAudio?: string | null;
  refText?: string | null;
  instruct?: string | null;
  neuralVoice?: string | null;
  speed: number;
  steps: number;
  format: VoiceFormat;
  outName?: string | null;
  saveVoiceName?: string | null;
  muxVideo?: string | null;
  muxMode?: VoiceMuxMode | null;
  outputDir?: string;
}

export interface CaptionsRequest {
  id: string;
  inputPath: string;
  model: WhisperModelId;
  language: string;
  format: CaptionFormat;
  style: CaptionStyle;
  wordsPerLine: number;
  fontSize: number;
  accentColor: string;
  burnVideo: boolean;
  outputDir?: string;
}

export interface AnalyzerRequest {
  id: string;
  inputPath: string;
  mode: AnalyzerMode;
  detector: SceneDetector;
  threshold: number;
  minSceneLen: number;
  splitClips: boolean;
  clipMode: ClipMode;
  sensitivity: number;
  outputDir?: string;
}

export interface BgRemoverRequest {
  id: string;
  inputPath: string;
  model: BgRemoverModel;
  outputFormat: BgOutputFormat;
  trimStart?: string | null;
  trimEnd?: string | null;
  outputDir?: string;
}

export interface AutoCutRequest {
  id: string;
  inputPath: string;
  threshold: string;
  margin: string;
  silentSpeed: string;
  exportFormat: AutoCutExport;
  outputDir?: string;
}

export interface VoiceProfile {
  id: string;
  name: string;
  audioPath: string;
  refText: string;
  createdAt: number;
}

export interface MediaProbeResult {
  path: string;
  fileName: string;
  isVideo: boolean;
  duration: number;
  sampleRate: number;
  channels: number;
  width: number | null;
  height: number | null;
  fps: number | null;
  codec: string;
  sizeBytes: number;
}

export interface SvfiRequest {
  id: string;
  inputPath: string;
  clipName: string;
  model: SvfiModelId;
  fpsMode: SvfiFpsMode;
  factor: SvfiFactor;
  targetFps: number;
  encoder: SvfiEncoder;
  tenBit: boolean;
  sceneGuard: boolean;
  sceneSensitivity: SvfiSceneSensitivity;
  dedupEnabled: boolean;
  dedupThreshold: number;
  flowScale: SvfiFlowScale;
  temporalTta: boolean;
  spatialTta: boolean;
  deblock: boolean;
  casSharpen: boolean;
  detailEnhance: boolean;
  removeCaptions: boolean;
  keepAudio: boolean;
  safeFpsCap: boolean;
  trimEnabled: boolean;
  trimStart: string;
  trimEnd: string;
  outputDir?: string;
}

export interface PatcherRequest {
  id: string;
  inputPath: string;
  clipName?: string;
  mode: PatcherMode;
  hdrStrength: PatcherHdrStrength;
  outputDir?: string;
}

export interface EncoderRequest {
  id: string;
  inputPath: string;
  clipName?: string;
  preset: EncoderPreset;
  resolution: EncoderResolution;
  rateMode: EncoderRateMode;
  crf: number;
  bitrateMbps: number;
  bitrateKbps?: number;
  multiPass?: boolean;
  turboPass?: boolean;
  vbvMaxrateKbps?: number;
  outputDir?: string;
}

export type JobKind =
  | 'download'
  | 'svfi'
  | 'patcher'
  | 'encoder'
  | 'separation'
  | 'convert'
  | 'clip'
  | 'voice'
  | 'captions'
  | 'analyze'
  | 'bgremove'
  | 'autocut';

export type JobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface QueueJob {
  id: string;
  kind: JobKind;
  title: string;
  subtitle: string;
  status: JobStatus;
  progress: number;
  stage: string;
  speed?: string;
  eta?: string;
  sizeText?: string;
  thumbnail?: string | null;
  outputPath?: string;
  outputDir?: string;
  vocalsPath?: string;
  instrumentalPath?: string;
  sourceInputPath?: string;
  sourceUrl?: string;
  downloadQuality?: QualityPreset;
  downloadFormat?: DownloadFormat;
  extraJson?: string;
  error?: string;
  logs: string[];
  createdAt: number;
}

export interface JobEvent {
  id: string;
  kind: JobKind;
  status: JobStatus;
  progress?: number;
  stage?: string;
  speed?: string;
  eta?: string;
  sizeText?: string;
  title?: string;
  thumbnail?: string | null;
  extractor?: string;
  outputPath?: string;
  outputDir?: string;
  vocalsPath?: string;
  instrumentalPath?: string;
  extraJson?: string;
  error?: string;
  logLine?: string;
}

export interface AudioWaveformData {
  durationSec: number;
  peaks: number[];
}

export interface EngineStatus {
  ytDlp: { ready: boolean; version: string; path: string };
  ffmpeg: { ready: boolean; version: string; path: string };
  aiEngine: { ready: boolean; version: string; backend: string; pythonPath: string };
  gpuName: string;
  nvencReady: boolean;
  rifeReady: boolean;
  rifeModels: string[];
  cachedModels: Record<string, boolean>;
}

export interface AnalyzerStreamItem {
  label: string;
  width: number;
  height: number;
  fps: number;
  bitrateBps: number;
  codec: string;
  bytes: number;
  url: string;
}

export interface AnalyzerReport {
  platform: string;
  url: string;
  id: string;
  title: string;
  authorHandle: string;
  authorName: string;
  authorAvatar: string;
  authorFollowers: number | null;
  region: string;
  createdTime: number | null;
  duration: number;
  sourceLabel: string;
  shoreTags: string[];
  isImageOnly?: boolean;
  statistics: {
    views: number | null;
    likes: number | null;
    comments: number | null;
    favorites: number | null;
    shares: number | null;
    downloads: number | null;
  };
  shadowban: {
    status: 'clear' | 'flagged';
    label: string;
    detail: string;
  };
  quality: {
    width: number | null;
    height: number | null;
    fps: number;
    codec: string;
    bitrateBps: number;
    bytes: number;
    hdrSignal: string;
    vqScore: number | null;
  };
  musicTitle: string;
  thumbnail: string;
  bestDownloadUrl: string;
  previewUrl?: string;
  wmUrl?: string;
  streams: AnalyzerStreamItem[];
  cachedVideoPath: string;
  fetchedAt: number;
}

export interface AnalyzerCacheState {
  url: string;
  cachedVideoPath: string;
  report: AnalyzerReport;
  lastUpdated: number;
}
