import React, { useState } from 'react';
import { FolderOpen, RefreshCw } from 'lucide-react';
import { requiemApi } from '../api/tauri';
import { SegmentedControl } from '../components/SegmentedControl';
import { ToggleSwitch } from '../components/ToggleSwitch';
import type { AppSettings, CookieBrowser, EngineStatus, GpuMode } from '../types/requiem';

interface SettingsViewProps {
  settings: AppSettings;
  onUpdateSettings: (next: AppSettings) => void;
  engineStatus: EngineStatus | null;
  onRefreshEngine: () => Promise<void>;
}

const GPU_OPTIONS: Array<{ value: GpuMode; label: string }> = [
  { value: 'auto', label: 'Auto' },
  { value: 'cuda', label: 'CUDA' },
  { value: 'directml', label: 'DirectML' },
  { value: 'cpu', label: 'CPU' },
];

const COOKIE_OPTIONS: Array<{ value: CookieBrowser; label: string }> = [
  { value: 'none', label: 'None' },
  { value: 'chrome', label: 'Chrome' },
  { value: 'edge', label: 'Edge' },
  { value: 'firefox', label: 'Firefox' },
  { value: 'brave', label: 'Brave' },
];

type PathKey =
  | 'videoDownloadDir'
  | 'audioDownloadDir'
  | 'svfiDir'
  | 'patcherDir'
  | 'encoderDir'
  | 'separationDir';

export const SettingsView: React.FC<SettingsViewProps> = ({
  settings,
  onUpdateSettings,
  engineStatus,
  onRefreshEngine,
}) => {
  const [updatingYt, setUpdatingYt] = useState(false);
  const [updateMsg, setUpdateMsg] = useState<string | null>(null);

  const pickDir = async (key: PathKey) => {
    const picked = await requiemApi.fs.pickDirectory(settings[key]);
    if (picked) {
      onUpdateSettings({ ...settings, [key]: picked });
    }
  };

  const handleUpdateYtDlp = async () => {
    setUpdatingYt(true);
    setUpdateMsg(null);
    const res = await requiemApi.engine.updateYtDlp();
    setUpdateMsg(res.output);
    await onRefreshEngine();
    setUpdatingYt(false);
  };

  const pathRows: Array<{ key: PathKey; label: string }> = [
    { key: 'videoDownloadDir', label: 'Video Downloads Folder' },
    { key: 'audioDownloadDir', label: 'Audio Downloads Folder' },
    { key: 'svfiDir', label: 'Interpolation Output Folder' },
    { key: 'patcherDir', label: 'Patcher Output Folder' },
    { key: 'encoderDir', label: 'Encoder Output Folder' },
    { key: 'separationDir', label: 'Vocal Remover Output Folder' },
  ];

  return (
    <div className="rq-main-inner" style={{ maxWidth: '760px', marginInline: '0' }}>
      <div className="rq-page-header">
        <div>
          <h1 className="rq-page-title">Settings</h1>
          <p className="rq-page-subtitle">
            Dedicated tool folders, hardware acceleration, and Rust runtime diagnostics
          </p>
        </div>
      </div>

      {/* Section 1: Output Paths */}
      <section className="rq-card rq-stagger-1" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
        <div className="rq-card-title" style={{ marginBottom: 0 }}>
          <span>Output Paths</span>
        </div>

        {pathRows.map((row) => (
          <div key={row.key} style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <span style={{ fontSize: '12.5px', color: 'var(--ink-secondary)' }}>{row.label}</span>
            <div style={{ display: 'flex', gap: '8px' }}>
              <div
                className="mono"
                style={{
                  flex: 1,
                  backgroundColor: 'var(--bg-control)',
                  borderRadius: '10px',
                  padding: '9px 12px',
                  fontSize: '12px',
                  color: 'var(--ink-primary)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {settings[row.key]}
              </div>
              <button type="button" className="rq-btn-ghost" onClick={() => void pickDir(row.key)}>
                Browse
              </button>
              <button
                type="button"
                className="rq-btn-ghost"
                onClick={() => void requiemApi.fs.openFolder(settings[row.key])}
              >
                <FolderOpen size={14} />
              </button>
            </div>
          </div>
        ))}

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingTop: '4px' }}>
          <div>
            <div style={{ fontSize: '13.5px', fontWeight: 500 }}>Open folder when download finishes</div>
            <div style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
              Automatically open the destination folder upon completion
            </div>
          </div>
          <ToggleSwitch
            checked={settings.openFolderOnFinish}
            onChange={(next) => onUpdateSettings({ ...settings, openFolderOnFinish: next })}
            label="Open folder on finish"
          />
        </div>
      </section>

      {/* Section 2: Compute & Zero-Idle Memory */}
      <section className="rq-card rq-stagger-2" style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
        <div className="rq-card-title" style={{ marginBottom: 0 }}>
          <span>Compute & Zero-Idle Memory</span>
          {engineStatus?.gpuName && (
            <span className="mono" style={{ fontSize: '11px', color: 'var(--ink-muted)', textTransform: 'none' }}>
              {engineStatus.gpuName}
            </span>
          )}
        </div>

        <div>
          <div style={{ fontSize: '12.5px', color: 'var(--ink-secondary)', marginBottom: '8px' }}>
            GPU Acceleration
          </div>
          <SegmentedControl
            options={GPU_OPTIONS}
            value={settings.gpuMode}
            onChange={(gpuMode) => onUpdateSettings({ ...settings, gpuMode })}
            variant="subtle"
          />
        </div>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div>
            <div style={{ fontSize: '13.5px', fontWeight: 500 }}>Ephemeral AI Worker Policy</div>
            <div style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
              Auto-unload AI separation worker immediately after each job (0 MB idle RAM / VRAM)
            </div>
          </div>
          <ToggleSwitch
            checked={settings.autoUnloadWorker}
            onChange={(next) => onUpdateSettings({ ...settings, autoUnloadWorker: next })}
            label="Ephemeral AI Worker Policy"
          />
        </div>
      </section>

      {/* Section 3: Browser Cookies */}
      <section className="rq-card rq-stagger-3" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
        <div className="rq-card-title" style={{ marginBottom: 0 }}>
          <span>Browser Cookies</span>
        </div>
        <div style={{ fontSize: '12.5px', color: 'var(--ink-secondary)' }}>
          Import session cookies from a local browser when downloading age-restricted or login-gated clips.
        </div>
        <SegmentedControl
          options={COOKIE_OPTIONS}
          value={settings.cookieBrowser}
          onChange={(cookieBrowser) => onUpdateSettings({ ...settings, cookieBrowser })}
          variant="subtle"
        />
      </section>

      {/* Section 4: Engine Diagnostics */}
      <section className="rq-card rq-stagger-4" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
        <div className="rq-card-title" style={{ marginBottom: 0 }}>
          <span>Engine Diagnostics</span>
          <div style={{ display: 'flex', gap: '8px' }}>
            <button
              type="button"
              className="rq-btn-ghost"
              style={{ height: '28px', fontSize: '11.5px', textTransform: 'none', letterSpacing: 0 }}
              disabled={updatingYt}
              onClick={handleUpdateYtDlp}
            >
              <RefreshCw size={12} />
              <span>{updatingYt ? 'Updating yt-dlp...' : 'Update yt-dlp'}</span>
            </button>
            <button
              type="button"
              className="rq-btn-ghost"
              style={{ height: '28px', fontSize: '11.5px', textTransform: 'none', letterSpacing: 0 }}
              onClick={() => void onRefreshEngine()}
            >
              Re-check
            </button>
          </div>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: '10px' }}>
          {[
            {
              name: 'yt-dlp',
              ready: engineStatus?.ytDlp.ready ?? false,
              detail: engineStatus?.ytDlp.version ?? 'Checking...',
            },
            {
              name: 'FFmpeg',
              ready: engineStatus?.ffmpeg.ready ?? false,
              detail: engineStatus?.ffmpeg.ready
                ? `${engineStatus.ffmpeg.version}${engineStatus.nvencReady ? ' · NVENC' : ''}`
                : 'Checking...',
            },
            {
              name: 'RIFE Interpolation',
              ready: engineStatus?.rifeReady ?? false,
              detail: engineStatus?.rifeReady
                ? `${engineStatus.rifeModels.length} Vulkan + CUDA models`
                : 'RIFE engine missing',
            },
            {
              name: 'AI Engine',
              ready: engineStatus?.aiEngine.ready ?? false,
              detail: engineStatus?.aiEngine.ready
                ? `v${engineStatus.aiEngine.version} · ${engineStatus.aiEngine.backend}`
                : 'Unavailable',
            },
          ].map((item) => (
            <div
              key={item.name}
              style={{
                backgroundColor: 'var(--bg-control)',
                borderRadius: '10px',
                padding: '12px',
                display: 'flex',
                flexDirection: 'column',
                gap: '6px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <span style={{ fontSize: '13px', fontWeight: 600 }}>{item.name}</span>
                <span className={`rq-status-dot ${item.ready ? 'ready' : 'idle'}`} />
              </div>
              <div className="mono" style={{ fontSize: '11.5px', color: 'var(--ink-secondary)' }}>
                {item.detail}
              </div>
            </div>
          ))}
        </div>

        {updateMsg && (
          <div className="mono" style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', backgroundColor: 'var(--bg-rail)', padding: '10px', borderRadius: '8px' }}>
            {updateMsg}
          </div>
        )}
      </section>
    </div>
  );
};
