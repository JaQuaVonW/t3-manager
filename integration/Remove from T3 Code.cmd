@echo off
rem Takes T3 Manager and T3 Graph out of T3 Code. Waits in the background until T3 Code is closed,
rem then reopens it.
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 goto nonode
powershell -NoProfile -WindowStyle Hidden -Command "$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }; $node = (Get-Command node -ErrorAction Stop).Source; Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ('\"' + $node + '\" \"%~dp0patch.mjs\" restore --wait --relaunch'); CurrentDirectory = '%~dp0'; ProcessStartupInformation = $si } | Out-Null"
echo Quit T3 Code if it's open. It reopens by itself without Manager and Graph.
echo Progress: "%~dp0patch.log"
timeout /t 8 >nul
exit /b 0
:nonode
echo This needs Node.js 18 or newer. Get it from https://nodejs.org and run this again.
pause
exit /b 1
