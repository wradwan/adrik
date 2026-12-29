# Puts an "Adrik" shortcut on the Desktop. With -Startup it also opens the widget when Windows starts.
#   powershell -ExecutionPolicy Bypass -File install-shortcut.ps1 [-Startup]
param([switch]$Startup)
$cmd  = Join-Path $PSScriptRoot "adrik-widget.cmd"
$icon = Join-Path $PSScriptRoot "..\..\web\apple-touch-icon.png"
$sh = New-Object -ComObject WScript.Shell
$targets = @([Environment]::GetFolderPath("Desktop"))
if ($Startup) { $targets += [Environment]::GetFolderPath("Startup") }
foreach ($dir in $targets) {
  $lnk = $sh.CreateShortcut((Join-Path $dir "Adrik.lnk"))
  $lnk.TargetPath = $cmd
  $lnk.WorkingDirectory = $PSScriptRoot
  $lnk.WindowStyle = 7   # run the .cmd minimized so no console flashes
  $lnk.Description = "Adrik: which jama'ah you can still catch"
  $lnk.Save()
  Write-Host "Shortcut: $(Join-Path $dir 'Adrik.lnk')"
}
