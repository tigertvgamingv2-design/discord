<# : batch launcher (this top part runs in cmd, the rest is PowerShell)
@echo off
title Mayhem Helper
set "MH_SELF=%~f0"
powershell -NoProfile -ExecutionPolicy Bypass -Command "iex (Get-Content -Raw -LiteralPath $env:MH_SELF)"
pause
exit /b
#>

# ---------------------------------------------------------------------------
# Mayhem Helper
# Reads YOUR OWN match history from the League client on this PC (while you're
# logged in) and sends your ARAM: Mayhem games to the Discord bot.
# It never sees or asks for your password. Close this window to stop it.
# The bot fills in the three values below when you download this file.
# ---------------------------------------------------------------------------
$Webhook = '__WEBHOOK__'
$Token = '__TOKEN__'
$BotId = '__BOTID__'
$CheckEverySeconds = 180

$ErrorActionPreference = 'Stop'
$Dir = Join-Path $env:APPDATA 'MayhemHelper'
New-Item -ItemType Directory -Force -Path $Dir | Out-Null
# v2: resend everything once so older games get their augments and items too.
$SentFile = Join-Path $Dir 'sent-v2.txt'

# First run: copy into AppData and start with Windows (minimised).
$installed = Join-Path $Dir 'mayhem-helper.cmd'
if ($env:MH_SELF -and ($env:MH_SELF -ne $installed)) {
  Copy-Item -LiteralPath $env:MH_SELF -Destination $installed -Force
  $startup = [Environment]::GetFolderPath('Startup')
  $line = '@start "Mayhem Helper" /min "' + $installed + '"'
  Set-Content -LiteralPath (Join-Path $startup 'Mayhem Helper.cmd') -Value $line -Encoding Default
  Write-Host 'Installed. Mayhem Helper will now start by itself when Windows starts.'
  Write-Host 'You can delete the file you downloaded.'
  Write-Host ''
}

# The League client uses a self-signed certificate on 127.0.0.1. Trust it for 127.0.0.1 only.
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
if (-not ('MhCert' -as [type])) {
  Add-Type -TypeDefinition @"
using System.Net;
using System.Net.Security;
using System.Security.Cryptography.X509Certificates;
public static class MhCert {
  public static bool Check(object sender, X509Certificate cert, X509Chain chain, SslPolicyErrors errors) {
    if (errors == SslPolicyErrors.None) return true;
    var req = sender as HttpWebRequest;
    return req != null && req.RequestUri.Host == "127.0.0.1";
  }
  public static void Install() { ServicePointManager.ServerCertificateValidationCallback = Check; }
}
"@
}
[MhCert]::Install()

# Port and password for the League client's local API (only works while the client is open).
function Get-Lcu {
  $proc = Get-CimInstance Win32_Process -Filter "Name='LeagueClientUx.exe'" -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($proc -and $proc.CommandLine) {
    $port = [regex]::Match($proc.CommandLine, '--app-port=(\d+)').Groups[1].Value
    $pass = [regex]::Match($proc.CommandLine, '--remoting-auth-token=([\w-]+)').Groups[1].Value
    if ($port -and $pass) { return @{ Port = $port; Pass = $pass } }
  }
  if ($proc) {
    # Fall back to the lockfile next to the client.
    $exe = Get-Process -Id $proc.ProcessId -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Path -ErrorAction SilentlyContinue
    if ($exe) {
      $lockfile = Join-Path (Split-Path $exe) 'lockfile'
      if (Test-Path -LiteralPath $lockfile) {
        $fs = [IO.File]::Open($lockfile, 'Open', 'Read', 'ReadWrite')
        $reader = New-Object IO.StreamReader($fs)
        $parts = $reader.ReadToEnd().Split(':')
        $reader.Close()
        return @{ Port = $parts[2]; Pass = $parts[3] }
      }
    }
  }
  return $null
}

function Invoke-Lcu($lcu, $path) {
  $auth = [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes('riot:' + $lcu.Pass))
  $res = Invoke-WebRequest -Uri ('https://127.0.0.1:' + $lcu.Port + $path) -Headers @{ Authorization = 'Basic ' + $auth } -UseBasicParsing
  return ([Text.Encoding]::UTF8.GetString($res.RawContentStream.ToArray()) | ConvertFrom-Json)
}

function Send-Game($payload) {
  $json = $payload | ConvertTo-Json -Compress
  $body = @{
    content = '<@' + $BotId + '> mhs1 ' + $Token + ' ' + $json
    username = 'Mayhem Helper'
    allowed_mentions = @{ users = @($BotId) }
  } | ConvertTo-Json -Compress -Depth 5
  Invoke-RestMethod -Method Post -Uri $Webhook -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body)) -UseBasicParsing | Out-Null
}

$sent = @{}
if (Test-Path -LiteralPath $SentFile) {
  foreach ($l in [IO.File]::ReadAllLines($SentFile)) { if ($l) { $sent[$l] = $true } }
}

Write-Host 'Mayhem Helper is running. Leave this window open (you can minimise it).'
Write-Host "It checks your League client every $([int]($CheckEverySeconds / 60)) minutes while the client is open."
Write-Host ''
$waiting = $false

while ($true) {
  try {
    $lcu = Get-Lcu
    if (-not $lcu) {
      if (-not $waiting) { Write-Host "$(Get-Date -Format HH:mm) Waiting for the League client to open..." }
      $waiting = $true
    } else {
      $waiting = $false
      $me = Invoke-Lcu $lcu '/lol-summoner/v1/current-summoner'
      $riot = '' + $me.gameName + '#' + $me.tagLine
      $hist = Invoke-Lcu $lcu '/lol-match-history/v1/products/lol/current-summoner/matches?begIndex=0&endIndex=100' # the client only keeps about the last 30 games
      $new = 0
      # Oldest first, so the cards land in #mayhem-stats in the order the games were played.
      foreach ($g in @($hist.games.games | Sort-Object { [int64]$_.gameCreation })) {
        $id = [string]$g.gameId
        if (-not $id -or $sent[$id]) { continue }
        $mode = [string]$g.gameMode
        $queue = [int]$g.queueId
        # Mayhem: its own queue/mode, or any Howling Abyss game that isn't normal ARAM / ARAM Clash / Poro King.
        $isMayhem = ($queue -eq 2400) -or ($mode -match 'KIWI|MAYHEM') -or (($g.mapId -eq 12) -and (@(450, 100, 65, 720, 920) -notcontains $queue))
        if (-not $isMayhem) { continue }

        $len = [int]$g.gameDuration
        if ($len -gt 20000) { $len = [int]($len / 1000) }
        if ($len -lt 240) { $sent[$id] = $true; continue } # remake

        $ident = @($g.participantIdentities) | Where-Object { $_.player.puuid -eq $me.puuid } | Select-Object -First 1
        $part = $null
        if ($ident) { $part = @($g.participants) | Where-Object { $_.participantId -eq $ident.participantId } | Select-Object -First 1 }
        if (-not $part) { $part = @($g.participants)[0] }
        $s = $part.stats
        $team = 'BLUE'
        if ($part.teamId -eq 200) { $team = 'RED' }
        $augs = @(1..6 | ForEach-Object { [int]$s."playerAugment$_" } | Where-Object { $_ -gt 0 })
        $items = @(0..6 | ForEach-Object { [int]$s."item$_" } | Where-Object { $_ -gt 0 })

        Send-Game ([ordered]@{
          v = 1; id = $id; riot = $riot; q = $queue; mode = $mode; map = [int]$g.mapId
          start = [int64]$g.gameCreation; len = $len; champ = [int]$part.championId; team = $team
          win = [bool]$s.win; k = [int]$s.kills; d = [int]$s.deaths; a = [int]$s.assists
          cs = ([int]$s.totalMinionsKilled + [int]$s.neutralMinionsKilled)
          dmg = [int]$s.totalDamageDealtToChampions; mk = [int]$s.largestMultiKill
          aug = $augs; items = $items
        })
        $sent[$id] = $true
        [IO.File]::AppendAllText($SentFile, $id + "`r`n")
        $new++
        Start-Sleep -Seconds 2
      }
      if ($new) { Write-Host "$(Get-Date -Format HH:mm) Sent $new Mayhem game(s) for $riot" }
    }
  } catch {
    Write-Host "$(Get-Date -Format HH:mm) Problem: $($_.Exception.Message) (will try again)"
  }
  Start-Sleep -Seconds $CheckEverySeconds
}
