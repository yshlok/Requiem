import React from 'react';
import {
  Activity,
  AudioLines,
  Download,
  Gauge,
  Layers,
  Settings,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import type { AppView, EngineStatus, GpuMode } from '../types/requiem';

interface NavRailProps {
  currentView: AppView;
  onSelectView: (view: AppView) => void;
  activeCount: number;
  engineStatus: EngineStatus | null;
  gpuMode: GpuMode;
}

export const NavRail: React.FC<NavRailProps> = ({
  currentView,
  onSelectView,
  activeCount,
  engineStatus,
  gpuMode,
}) => {
  const navItems: Array<{ id: AppView; label: string; icon: React.ReactNode; badge?: number }> = [
    { id: 'downloader', label: 'Downloader', icon: <Download size={17} strokeWidth={1.8} /> },
    { id: 'svfi', label: 'Interpolation', icon: <Sparkles size={17} strokeWidth={1.8} /> },
    { id: 'patcher', label: 'Patcher', icon: <ShieldCheck size={17} strokeWidth={1.8} /> },
    { id: 'encoder', label: 'Encoder', icon: <Gauge size={17} strokeWidth={1.8} /> },
    { id: 'vocal-remover', label: 'Vocal Remover', icon: <AudioLines size={17} strokeWidth={1.8} /> },
    { id: 'analyzer', label: 'Analyzer', icon: <Activity size={17} strokeWidth={1.8} /> },
    {
      id: 'queue',
      label: 'Queue',
      icon: <Layers size={17} strokeWidth={1.8} />,
      badge: activeCount > 0 ? activeCount : undefined,
    },
  ];

  const coreReady = Boolean(engineStatus?.ytDlp.ready && engineStatus?.ffmpeg.ready);

  return (
    <aside className="rq-rail">
      <nav className="rq-rail-nav" aria-label="Primary Navigation">
        {navItems.map((item) => {
          const active = currentView === item.id;
          return (
            <button
              key={item.id}
              type="button"
              className={`rq-nav-item ${active ? 'active' : ''}`}
              onClick={() => onSelectView(item.id)}
              title={item.label}
            >
              {item.icon}
              <span className="rq-nav-label">{item.label}</span>
              {item.badge !== undefined && <span className="rq-nav-badge">{item.badge}</span>}
            </button>
          );
        })}
      </nav>

      <div className="rq-rail-footer">
        <div className="rq-engine-readout">
          <div className="rq-engine-row">
            <span className={`rq-status-dot ${coreReady ? 'ready' : 'idle'}`} />
            <span>{coreReady ? 'Rust Core Ready' : 'Checking Engine'}</span>
          </div>
          <div className="rq-engine-row" style={{ color: 'var(--ink-muted)', fontSize: '11px' }}>
            <span className="mono">
              GPU: {gpuMode.toUpperCase()} · {engineStatus?.nvencReady ? 'NVENC' : engineStatus?.aiEngine.backend || 'CPU'}
            </span>
          </div>
        </div>

        <button
          type="button"
          className={`rq-nav-item ${currentView === 'settings' ? 'active' : ''}`}
          onClick={() => onSelectView('settings')}
          title="Settings"
        >
          <Settings size={17} strokeWidth={1.8} />
          <span className="rq-nav-label">Settings</span>
        </button>
      </div>
    </aside>
  );
};
