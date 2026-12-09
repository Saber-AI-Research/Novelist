@echo off
rem Novelist CLI shim for Windows.
rem Copy or alias to a directory on PATH (e.g. via the in-app installer);
rem forwards all args to the bundled novelist.exe and detaches.

setlocal
set "SHIM_DIR=%~dp0"
set "NOVELIST_EXE="

rem Conventional install layouts:
rem   resources\bundled-cli\novelist.cmd  -> ..\..\novelist.exe
rem   resources\bundled-cli\novelist.cmd  -> ..\novelist.exe
for %%P in (
    "%SHIM_DIR%..\..\novelist.exe"
    "%SHIM_DIR%..\novelist.exe"
    "%SHIM_DIR%novelist.exe"
) do (
    if not defined NOVELIST_EXE if exist %%~fP set "NOVELIST_EXE=%%~fP"
)

if not defined NOVELIST_EXE (
    echo novelist: cannot locate novelist.exe near %SHIM_DIR% 1>&2
    echo          re-run "Install 'novelist' command in PATH" from inside the app. 1>&2
    endlocal
    exit /b 1
)

rem `novelist mcp` is a stdio server: the agent talks to it over this
rem process's stdin/stdout, so run it in the foreground and keep the pipes.
rem `start` would detach them.
if /i "%~1"=="mcp" goto :foreground

start "" "%NOVELIST_EXE%" %*
endlocal
exit /b 0

:foreground
"%NOVELIST_EXE%" %*
endlocal & exit /b %ERRORLEVEL%
