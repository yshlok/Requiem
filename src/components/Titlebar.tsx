import React, { useEffect, useState } from 'react';
import { Copy, Minus, Square, X } from 'lucide-react';
import { requiemApi } from '../api/tauri';
import type { QueueJob } from '../types/requiem';

interface TitlebarProps {
  activeJob: QueueJob | undefined;
  onOpenQueue: () => void;
}

const KIND_LABELS: Record<string, string> = {
  download: 'Downloading',
  svfi: 'Interpolating',
  separation: 'Separating',
  convert: 'Converting',
  clip: 'Clipping',
};

export const Titlebar: React.FC<TitlebarProps> = ({ activeJob, onOpenQueue }) => {
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    requiemApi.window.isMaximized().then(setMaximized).catch(() => {});
    return requiemApi.window.onMaximizedChange(setMaximized);
  }, []);

  return (
    <header className="rq-titlebar" data-tauri-drag-region>
      <div className="rq-titlebar-brand" data-tauri-drag-region>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="2" y="2" width="20" height="20" rx="5" fill="#FFFFFF" />
          <path
            d="M8.5 16.5V7.5H13.2C15.1 7.5 16.3 8.6 16.3 10.3C16.3 11.7 15.4 12.7 14 13L16.6 16.5H14.1L11.8 13.2H10.5V16.5H8.5ZM10.5 11.5H13C13.9 11.5 14.3 11.0 14.3 10.3C14.3 9.6 13.9 9.2 13 9.2H10.5V11.5Z"
            fill="#050505"
          />
        </svg>
        <span className="rq-titlebar-wordmark">REQUIEM</span>
        <span className="rq-titlebar-version">v2.0</span>
      </div>

      {activeJob ? (
        <button
          type="button"
          className="rq-titlebar-status tabular"
          onClick={onOpenQueue}
          title="View active job in Queue"
        >
          <span className="rq-status-dot ready" />
          <span>
            {KIND_LABELS[activeJob.kind] || 'Working'} · {Math.round(activeJob.progress)}%
          </span>
        </button>
      ) : (
        <div data-tauri-drag-region />
      )}

      <div className="rq-window-controls">
        <button
          type="button"
          className="rq-win-btn"
          aria-label="Minimize"
          onClick={() => void requiemApi.window.minimize()}
        >
          <Minus size={14} strokeWidth={1.75} />
        </button>
        <button
          type="button"
          className="rq-win-btn"
          aria-label={maximized ? 'Restore' : 'Maximize'}
          onClick={() => void requiemApi.window.toggleMaximize()}
        >
          {maximized ? <Copy size={12} strokeWidth={1.75} /> : <Square size={12} strokeWidth={1.75} />}
        </button>
        <button
          type="button"
          className="rq-win-btn close"
          aria-label="Close"
          onClick={() => void requiemApi.window.close()}
        >
          <X size={14} strokeWidth={1.75} />
        </button>
      </div>
    </header>
  );
};
