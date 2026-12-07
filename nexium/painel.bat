@echo off
chcp 65001 >nul
cd /d "%~dp0.."
node nexium\painel.mjs %1
echo.
pause
