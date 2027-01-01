import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import type {
  AnalyzerCacheState,
  AnalyzerRequest,
  AppSettings,
  AudioWaveformData,
  AutoCutRequest,
  BgRemoverRequest,
  CaptionsRequest,
  ClipRequest,
  ConvertRequest,
  CookieBrowser,
  DownloadRequest,
  EncoderRequest,
  EngineStatus,
  JobEvent,
  MediaInspectResult,
  MediaProbeResult,
  PatcherRequest,
  QueueJob,
  SeparationRequest,
  SvfiRequest,
  VoiceProfile,
  VoiceStudioRequest,
} from '../types/requiem';

const appWin = getCurrentWebviewWindow();

export const requiemApi = {
  window: {
    minimize: () => invoke<void>('win_minimize'),
    toggleMaximize: () => invoke<boolean>('win_toggle_maximize'),
    close: () => invoke<void>('win_close'),
    isMaximized: () => invoke<boolean>('win_is_maximized'),
    onMaximizedChange: (cb: (maximized: boolean) => void) => {
      let unlisten: (() => void) | undefined;
      void appWin
        .onResized(async () => {
          cb(await appWin.isMaximized());
        })
        .then((fn) => {
          unlisten = fn;
        });
      return () => {
        unlisten?.();
      };
    },
    onFileDrop: (cb: (event: { type: 'enter' | 'over' | 'drop' | 'leave'; paths: string[] }) => void) => {
      let unlisten: (() => void) | undefined;
      void appWin
        .onDragDropEvent((ev) => {
          if (ev.payload.type === 'enter') {
            cb({ type: 'enter', paths: ev.payload.paths ?? [] });
          } else if (ev.payload.type === 'over') {
            cb({ type: 'over', paths: [] });
          } else if (ev.payload.type === 'drop') {
            cb({ type: 'drop', paths: ev.payload.paths ?? [] });
          } else {
            cb({ type: 'leave', paths: [] });
          }
        })
        .then((fn) => {
          unlisten = fn;
        });
      return () => {
        unlisten?.();
      };
    },
  },
  settings: {
    get: () => invoke<AppSettings>('get_settings'),
    save: (next: AppSettings) => invoke<AppSettings>('save_settings_cmd', { next }),
    resetPreferences: () => invoke<AppSettings>('reset_preferences_cmd'),
  },
  history: {
    get: () => invoke<QueueJob[]>('get_history'),
    save: (jobs: QueueJob[]) => invoke<void>('save_history_cmd', { jobs }),
  },
  engine: {
    status: () => invoke<EngineStatus>('get_engine_status_cmd'),
    updateYtDlp: () => invoke<{ ok: boolean; output: string }>('update_ytdlp_cmd'),
  },
  media: {
    inspectUrl: (url: string, cookieBrowser: CookieBrowser) =>
      invoke<MediaInspectResult>('inspect_url_cmd', { url, cookieBrowser }),
    probeFile: (filePath: string) => invoke<MediaProbeResult>('probe_file_cmd', { filePath }),
    prepareVideoPreview: (filePath: string) =>
      invoke<string>('prepare_video_preview_cmd', { filePath }),
    getAudioWaveform: (filePath: string, bars = 160) =>
      invoke<AudioWaveformData>('get_audio_waveform_cmd', { filePath, bars }),
    readBytes: async (filePath: string) => {
      const buf = await invoke<ArrayBuffer>('read_media_bytes_cmd', { filePath });
      return new Uint8Array(buf);
    },
    getClipboardText: () => invoke<string>('get_clipboard_text_cmd'),
  },
  fs: {
    pickDirectory: (defaultPath?: string) =>
      invoke<string | null>('pick_directory_cmd', { defaultPath }),
    pickMediaFile: () => invoke<string | null>('pick_media_file_cmd'),
    listVideosInFolder: (dirPath: string) =>
      invoke<string[]>('list_videos_in_folder_cmd', { dirPath }),
    openFolder: (targetPath: string) => invoke<void>('open_folder_cmd', { targetPath }),
    revealFile: (filePath: string, fallbackDir?: string) =>
      invoke<void>('reveal_file_cmd', { filePath, fallbackDir }),
    readTextFile: (filePath: string) => invoke<string>('read_text_file_cmd', { filePath }),
  },
  voices: {
    list: () => invoke<VoiceProfile[]>('list_voice_profiles_cmd'),
    delete: (id: string) => invoke<boolean>('delete_voice_profile_cmd', { id }),
  },
  analyzer: {
    getCache: () => invoke<AnalyzerCacheState | null>('get_analyzer_cache_cmd'),
    analyzeUrl: (url: string) => invoke<AnalyzerCacheState>('analyze_media_url_cmd', { url }),
    cachePreview: () => invoke<AnalyzerCacheState>('cache_analyzer_preview_cmd'),
    refreshStats: () => invoke<AnalyzerCacheState>('refresh_analyzer_stats_cmd'),
    clearCache: () => invoke<void>('clear_analyzer_cache_cmd'),
    downloadBest: (params: {
      id: string;
      url: string;
      directUrl?: string | null;
      title?: string | null;
      thumbnail?: string | null;
    }) => invoke<void>('start_analyzer_download_cmd', params),
  },
  jobs: {
    startDownload: (req: DownloadRequest) => invoke<void>('start_download_cmd', { req }),
    updateQueuedDownload: (id: string, quality: string, format: string, outputDir?: string) =>
      invoke<boolean>('update_queued_download_cmd', { id, quality, format, outputDir }),
    cancelDownload: (id: string) => invoke<boolean>('cancel_download_cmd', { id }),
    startSeparation: (req: SeparationRequest) => invoke<void>('start_separation_cmd', { req }),
    cancelSeparation: (id: string) => invoke<boolean>('cancel_separation_cmd', { id }),
    saveSeparatedStem: (sourcePath: string, outputDir: string, targetFormat: string) =>
      invoke<string>('save_separated_stem_cmd', { sourcePath, outputDir, targetFormat }),
    startConvert: (req: ConvertRequest) => invoke<void>('start_convert_cmd', { req }),
    startClip: (req: ClipRequest) => invoke<void>('start_clip_cmd', { req }),
    cancelFfmpeg: (id: string) => invoke<boolean>('cancel_ffmpeg_cmd', { id }),
    startVoice: (req: VoiceStudioRequest) => invoke<void>('start_voice_cmd', { req }),
    startCaptions: (req: CaptionsRequest) => invoke<void>('start_captions_cmd', { req }),
    startAnalyze: (req: AnalyzerRequest) => invoke<void>('start_analyze_cmd', { req }),
    startBgRemove: (req: BgRemoverRequest) => invoke<void>('start_bgremove_cmd', { req }),
    startAutoCut: (req: AutoCutRequest) => invoke<void>('start_autocut_cmd', { req }),
    cancelStudio: (id: string) => invoke<boolean>('cancel_studio_cmd', { id }),
    startSvfi: (req: SvfiRequest) => invoke<void>('start_svfi_cmd', { req }),
    cancelSvfi: (id: string) => invoke<boolean>('cancel_svfi_cmd', { id }),
    startPatcher: (req: PatcherRequest) => invoke<void>('start_patcher_cmd', { req }),
    cancelPatcher: (id: string) => invoke<boolean>('cancel_patcher_cmd', { id }),
    startEncoder: (req: EncoderRequest) => invoke<void>('start_encoder_cmd', { req }),
    cancelEncoder: (id: string) => invoke<boolean>('cancel_encoder_cmd', { id }),
    onEvent: (cb: (ev: JobEvent) => void) => {
      let unlisten: (() => void) | undefined;
      void listen<JobEvent>('jobs:event', (ev) => cb(ev.payload)).then((fn) => {
        unlisten = fn;
      });
      return () => {
        unlisten?.();
      };
    },
  },
};
