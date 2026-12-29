@echo off
rem Opens the online Adrik widget as a small app window in Chrome, or Edge if Chrome isn't installed.
rem Optional: add ?lat=43.57&lng=-79.69 (fixed location), &mode=walking, &sort=iqama, &wudu=1 to WIDGET_URL.
set "WIDGET_URL=https://wradwan.github.io/adrik/widget.html"
set "B=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not exist "%B%" set "B=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
if not exist "%B%" set "B=%LocalAppData%\Google\Chrome\Application\chrome.exe"
if not exist "%B%" set "B=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not exist "%B%" set "B=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"
start "" "%B%" --app="%WIDGET_URL%" --window-size=380,575
