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
  $down = Join-Path $data 'download'
  New-Item -ItemType Directory -Force $down | Out-Null
  foreach ($f in $m.files) {
    $n++
    $to = Join-Path $root ($f.path -replace '/', '\')
    New-Item -ItemType Directory -Force (Split-Path $to) | Out-Null
    $have = (Test-Path $to) -and ((Get-FileHash $to -Algorithm SHA256).Hash -eq $f.sha256)
    if (-not $have) {
      Write-Host ("  [{0}/{1}] {2} ({3:N0} MB)" -f $n, $m.files.Count, $f.path, ($(if ($f.packed) { $f.packed } else { $f.size }) / 1MB))
      $part = Join-Path $down $f.asset
      $want = $(if ($f.packed) { $f.packed } else { $f.size })
      if ((Test-Path $part) -and (Get-Item $part).Length -gt $want) { Remove-Item $part }
      # A slow or broken line carries on from where it stopped, even if this window was closed.
      for ($try = 0; $try -lt 30 -and -not ((Test-Path $part) -and (Get-Item $part).Length -eq $want); $try++) {
        if ($try) { Write-Host '     The internet stopped. Trying again...'; Start-Sleep 3 }
        curl.exe -q -fL '-#' --connect-timeout 20 --speed-limit 200 --speed-time 30 --ssl-revoke-best-effort -C - -o $part "$base/$($f.asset)"
      }
      if (-not (Test-Path $part)) { throw 'The download did not work. Check the Wi-Fi, then run this again.' }
      if ($f.packed) {
        $in = [IO.File]::OpenRead($part); $gz = New-Object IO.Compression.GZipStream $in, ([IO.Compression.CompressionMode]::Decompress); $w = [IO.File]::Create($to)
        try { $gz.CopyTo($w) } finally { $w.Dispose(); $gz.Dispose(); $in.Dispose() }
        Remove-Item $part
      } else { Move-Item -Force $part $to }
      if ((Get-FileHash $to -Algorithm SHA256).Hash -ne $f.sha256) { throw "The download of $($f.path) was damaged. Please run this again." }
    }
  }
  $utf8 = New-Object Text.UTF8Encoding $false
  # The keys stay on this computer. They come from what is already here, from Joshua's Mac, or from him by hand.
  $file = Join-Path $data 'config.json'
  $config = $(if (Test-Path $file) { [IO.File]::ReadAllText($file) | ConvertFrom-Json } else { New-Object PSObject })
  if ($base -like 'http://*') { try { $config = (Invoke-WebRequest "$base/config.json" -UseBasicParsing).Content | ConvertFrom-Json } catch { } }
  if ($env:VACHANAM_KEY) { $config | Add-Member -Force geminiKey $env:VACHANAM_KEY.Trim() }
  if ($env:VACHANAM_BIBLE_KEY) { $config | Add-Member -Force bibleKey $env:VACHANAM_BIBLE_KEY.Trim() }
  if (-not $config.geminiKey) { $config | Add-Member -Force geminiKey (Read-Host '  Paste the AI key from Joshua, then press Enter').Trim() }
  [IO.File]::WriteAllText($file, ($config | ConvertTo-Json), $utf8)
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
