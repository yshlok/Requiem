@echo off
cd /d "%~dp0"
if exist "src-tauri\target\release\requiem.exe" (
  start "" "src-tauri\target\release\requiem.exe"
) else (
  call npm.cmd run build
  start "" "src-tauri\target\release\requiem.exe"
)
