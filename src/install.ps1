$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$base = '__BASE__'
$root = Join-Path $env:LOCALAPPDATA 'VideoCaptions'
$data = Join-Path $env:LOCALAPPDATA 'VideoCaptionsData'
Write-Host ''
Write-Host '  Installing Vachanam' -ForegroundColor Cyan
try {
  if (-not [Environment]::Is64BitOperatingSystem) { throw 'This computer has 32-bit Windows, which this app cannot run on.' }
  $policy = Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\CI\Policy' -ErrorAction SilentlyContinue
  if ($policy.SkuPolicyRequired -eq 1) { throw 'This computer is in Windows S mode, which only allows Microsoft Store apps. Open Settings > System > Activation > Switch out of S mode (free, cannot be undone), then run this again.' }
  Get-Process VideoCaptions -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$root\*" } | Stop-Process -Force
  Start-Sleep 1
  New-Item -ItemType Directory -Force $root, $data | Out-Null
  $signed = Invoke-RestMethod "$base/latest.json"
  $m = $signed.manifest | ConvertFrom-Json
  $n = 0
  foreach ($f in $m.files) {
    $n++
    $to = Join-Path $root ($f.path -replace '/', '\')
    New-Item -ItemType Directory -Force (Split-Path $to) | Out-Null
    $have = (Test-Path $to) -and ((Get-FileHash $to -Algorithm SHA256).Hash -eq $f.sha256)
    if (-not $have) {
      Write-Host ("  [{0}/{1}] {2} ({3:N0} MB)" -f $n, $m.files.Count, $f.path, ($f.size / 1MB))
      Invoke-WebRequest "$base/files/$($f.path)" -OutFile $to -UseBasicParsing
      if ((Get-FileHash $to -Algorithm SHA256).Hash -ne $f.sha256) { throw "The download of $($f.path) was damaged. Please run this again." }
    }
  }
  $utf8 = New-Object Text.UTF8Encoding $false
  [IO.File]::WriteAllText((Join-Path $data 'config.json'), (Invoke-WebRequest "$base/config.json" -UseBasicParsing).Content, $utf8)
  $exe = Join-Path $root 'VideoCaptions.exe'
  $shell = New-Object -ComObject WScript.Shell
  foreach ($place in 'Desktop', 'Programs') {
    $s = $shell.CreateShortcut((Join-Path ([Environment]::GetFolderPath($place)) 'Vachanam.lnk'))
    $s.TargetPath = $exe; $s.WorkingDirectory = $root; $s.IconLocation = (Join-Path $root 'vachanam.ico'); $s.Save()
    Remove-Item -LiteralPath (Join-Path ([Environment]::GetFolderPath($place)) 'Video Captions.lnk') -ErrorAction SilentlyContinue
  }
  Start-Process $exe
  Write-Host '  Done. Vachanam is on the desktop.' -ForegroundColor Green
} catch {
  Write-Host "  Could not install: $($_.Exception.Message)" -ForegroundColor Red
}
