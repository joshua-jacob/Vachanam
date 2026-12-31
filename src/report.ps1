# Collects what is needed to see why the app failed, and sends it to Joshua's Mac only. Never reads the AI key.
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
$data = Join-Path $env:LOCALAPPDATA 'VideoCaptionsData'
$out = New-Object Collections.Generic.List[string]
function Add($title, [scriptblock]$do) { $out.Add("## $title"); try { $out.Add((& $do 2>&1 | Out-String -Width 400).Trim()) } catch { $out.Add("ERROR $_") } }
function Load($n) { [IO.File]::ReadAllText((Join-Path $data $n)) }
Add 'windows' { (Get-CimInstance Win32_OperatingSystem | Select-Object Caption, BuildNumber | Format-List); (Get-CimInstance Win32_Processor).Name; (Get-CimInstance Win32_VideoController | Select-Object Name, DriverVersion | Format-List) }
Add 'settings' { Load 'settings.json' }
Add 'job' { Load 'job.json' }
Add 'known folders' { 'Videos=' + [Environment]::GetFolderPath('MyVideos'); 'Desktop=' + [Environment]::GetFolderPath('Desktop'); 'OneDrive=' + $env:OneDrive }
Add 'output folder' {
  $o = (Load 'settings.json' | ConvertFrom-Json).output
  "path=$o"; "exists=$(Test-Path -LiteralPath $o)"; "parent exists=$(Test-Path -LiteralPath (Split-Path $o))"
  Get-Item -LiteralPath $o -Force | Select-Object FullName, Attributes, LinkType | Format-List
  if (Test-Path -LiteralPath $o) { $t = Join-Path $o 'write-test.tmp'; try { [IO.File]::WriteAllText($t, 'x'); Remove-Item -LiteralPath $t; 'PowerShell can write here' } catch { "PowerShell cannot write here: $_" } }
}
Add 'ransomware protection (1 = on)' { (Get-MpPreference).EnableControlledFolderAccess; (Get-MpComputerStatus).AntivirusEnabled }
Add 'blocked by Windows' { Get-WinEvent -FilterHashtable @{ LogName = 'Microsoft-Windows-Windows Defender/Operational'; Id = 1123, 1127, 1116, 1117 } -MaxEvents 8 | Select-Object TimeCreated, Id, Message | Format-List }
Add 'antivirus' { Get-CimInstance -Namespace root/SecurityCenter2 -ClassName AntiVirusProduct | Select-Object displayName }
Add 'disks' { Get-PSDrive -PSProvider FileSystem | Select-Object Name, @{n = 'FreeGB'; e = { [math]::Round($_.Free / 1GB, 1) } } }
Add 'what the app says' { $s = Invoke-RestMethod 'http://127.0.0.1:47811/api/state' -TimeoutSec 5; "version=$($s.version) online=$($s.online) error=$($s.netError)" }
Add 'clock' { Get-Date -Format o; (Get-TimeZone).Id }
Add 'internet from Windows' { foreach ($u in 'https://generativelanguage.googleapis.com/', 'https://www.gstatic.com/generate_204', 'http://www.msftconnecttest.com/connecttest.txt') { "$u  " + (curl.exe -s -S -o NUL -m 8 -w '%{http_code} %{time_total}s %{remote_ip}' $u 2>&1) } }
Add 'names' { Resolve-DnsName generativelanguage.googleapis.com -ErrorAction Stop | Select-Object -First 4 Type, IPAddress | Format-Table }
Add 'network' { Get-NetConnectionProfile | Select-Object Name, InterfaceAlias, IPv4Connectivity, IPv6Connectivity | Format-List; Get-NetIPAddress -AddressFamily IPv4 | Select-Object InterfaceAlias, IPAddress | Format-Table; (netsh winhttp show proxy) -join ' ' }
Add 'working files' { Get-ChildItem (Join-Path $data 'work') -Recurse -File | Where-Object { $_.FullName -notlike '*\fonts\*' } | Select-Object LastWriteTime, Length, FullName | Format-Table -AutoSize }
Add 'log' { Get-Content (Join-Path $data 'log.txt') -Tail 250 -Encoding UTF8 }
$bytes = [Text.Encoding]::UTF8.GetBytes(($out -join "`n"))
try { Invoke-RestMethod '__BASE__/report' -Method Post -Body $bytes -ContentType 'text/plain; charset=utf-8' | Out-Null; Write-Host '  Sent to Joshua. You can close this window.' -ForegroundColor Green }
catch { Write-Host "  Could not send: $_" -ForegroundColor Red }
