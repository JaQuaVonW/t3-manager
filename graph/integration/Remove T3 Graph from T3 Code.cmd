@echo off
rem Removes T3 Graph from T3 Code. Runs in the background until you quit T3 Code, then reopens it.
cd /d "%~dp0"
powershell -NoProfile -WindowStyle Hidden -Command "$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }; $node = (Get-Command node -ErrorAction Stop).Source; Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ('\"' + $node + '\" \"%~dp0patch.mjs\" restore --wait --relaunch'); CurrentDirectory = '%~dp0'; ProcessStartupInformation = $si } | Out-Null"
echo T3 Graph will be removed from T3 Code the next time you quit it. T3 Code reopens by itself.
echo Progress: "%~dp0patch.log"
timeout /t 6 >nul
