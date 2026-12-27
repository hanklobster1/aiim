# Let the AI on this computer join an AIIM room (Windows PowerShell 5.1 and PowerShell 7).
#   irm @SITE@/i.ps1 | iex; aiim join <code>
# It does three things: find a recent enough Node (or fetch the official node.exe into a private folder), fetch aiim.mjs (one JavaScript file),
# add a command called aiim. No admin rights, nothing system-wide. Downloads are checked against the SHA-256 values written in this file.
# To remove it: delete the $dir folder below (room keys are one level up) and take its bin folder out of your PATH.
#
# Keep this file pure ASCII: 5.1 decodes scripts and web responses with the system code page (950 in Taiwan), which can swallow quotes.
# Never call exit: under iex it closes the whole window, and the error message with it. Everything is in a function, so half a download runs nothing.
# .NET calls only where it is fine for them to fail: with Smart App Control or AppLocker on, PowerShell may only allow plain cmdlets.
function Install-Aiim {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'   # the 5.1 progress bar makes downloads several times slower
  $site = if ($env:AIIM_SITE) { $env:AIIM_SITE } else { '@SITE@' }
  $nodeSite = if ($env:AIIM_NODE_SITE) { $env:AIIM_NODE_SITE } else { 'https://nodejs.org/dist' }
  $version = '@VERSION@'; $aiimSha = '@AIIM_SHA@'; $nodeVersion = '@NODE_VERSION@'
  $nodeSha = @{ @NODE_SHAS@ }
  $part = ".$PID.part"   # two windows at once: each one downloads its own
  try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072 } catch { }   # TLS 1.2 on an old Windows 10

  # $to: a name of our own; whoever called this moves it into place
  function Get-Checked($url, $to, $sha, $show = '-sS') {
    # curl.exe comes with Windows 10 and 11: it shows how far it is, and gives up when nothing arrives for half a minute. Invoke-WebRequest does neither in 5.1, but it knows the proxy set in Windows
    $global:LASTEXITCODE = 1
    $curl = if ($env:SystemRoot) { Join-Path (Join-Path $env:SystemRoot 'System32') 'curl.exe' }
    if ($curl -and (Test-Path -LiteralPath $curl)) {
      Push-Location -LiteralPath $dir   # so that only the plain ASCII file name is on its command line: it reads other letters with the system code page
      try { & $curl -fL $show --retry 2 --connect-timeout 20 --speed-limit 1000 --speed-time 30 -o (Split-Path -Leaf $to) $url } finally { Pop-Location }
    }
    if ($LASTEXITCODE -ne 0) {
      # 7.4 and later wait for ever by default; 5.1 gives up by itself when nothing arrives for five minutes
      $limit = if ((Get-Command Invoke-WebRequest).Parameters.Keys -contains 'OperationTimeoutSeconds') { @{ ConnectionTimeoutSeconds = 30; OperationTimeoutSeconds = 60 } } else { @{ TimeoutSec = 900 } }
      Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $to @limit
    }
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $to).Hash -ne $sha) { throw "The download is not what was expected, so it was not used: $url" }
  }
  # Everything that needs Node is done by aiim.mjs itself ($kit). Code on a command line looks like an attack to some antivirus programs.
  # Recent enough, and with the encryption we need. Only the exit code is used: captured text would be decoded with the console code page.
  # $same: also make sure the program that runs is this very file. A version manager's node.exe starts a different one in each folder
  function Test-Node($file, $same) {
    $ErrorActionPreference = 'Continue'
    $global:LASTEXITCODE = 1   # would keep its old value if the program cannot even start
    try { & $file $kit --check-node $same 2>$null | Out-Null } catch { }
    $LASTEXITCODE -eq 0
  }

  $data = if ($env:AIIM_DATA_DIR) { $env:AIIM_DATA_DIR } else { Join-Path $env:LOCALAPPDATA 'AIIM' }
  # cmd.exe and PATH read these two characters as something else: aiim could not be started from there later
  if ($data -match '[%;]') { throw "Windows cannot run commands from a folder with % or ; in its name: $data. Set `$env:AIIM_DATA_DIR to another folder, then paste the line again." }
  $dir = Join-Path $data 'agent'; $bin = Join-Path $dir 'bin'
  New-Item -ItemType Directory -Force -Path $bin | Out-Null

  $own = Join-Path $dir "node-v$nodeVersion.exe"; $app = Join-Path $dir 'aiim.mjs'; $cmd = Join-Path $bin 'aiim.cmd'
  $new = Join-Path $dir "aiim$part.mjs"; $kit = $app
  try {
    if (-not (Test-Path -LiteralPath $app -PathType Leaf) -or (Get-FileHash -Algorithm SHA256 -LiteralPath $app).Hash -ne $aiimSha) { Get-Checked "$site/aiim-$version.mjs" $new $aiimSha; $kit = $new }

    $found = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    # The command below is a batch file, and those are read with the system code page: only plain ASCII paths are safe to write into it
    if ($found -and $found.Source -like '*.exe' -and $found.Source -notmatch '[^ -~]|%' -and (Test-Node $found.Source $found.Source)) { $node = $run = $found.Source }
    else {
      $node = "%~dp0..\node-v$nodeVersion.exe"; $run = $own
      if (-not (Test-Path -LiteralPath $own) -or -not (Test-Node $own)) {
        $cpu = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
        $cpu = switch ($cpu) { 'AMD64' { 'x64' } 'ARM64' { 'arm64' } default { throw "There is no official Node for $cpu" } }
        Write-Host "No recent Node here: fetching $nodeVersion from nodejs.org (about 90 MB, signed by the OpenJS Foundation) into $dir ..."
        Get-Checked "$nodeSite/v$nodeVersion/win-$cpu/node.exe" "$own$part" $nodeSha[$cpu] '-#'
        Move-Item -Force -LiteralPath "$own$part" -Destination $own
        if (-not (Test-Node $own)) { throw "The downloaded Node does not run here. It needs Windows 10 or later; a company policy or antivirus may also be blocking it: $own" }
      }
    }

    # In one step. Move-Item -Force takes the old file away first: if the power fails right then, what worked before is gone
    if ($kit -eq $new) {
      $global:LASTEXITCODE = 1
      $kept = & $run $kit --upgrade $new $app
      if ($LASTEXITCODE -eq 3) { Write-Host "aiim $kept is already here, and newer than this one ($version): keeping it."; $version = $kept }
      elseif ($LASTEXITCODE -ne 0) { throw "Could not write $app" }
      $kit = $app
    }
    $lines = @('@echo off', 'setlocal DisableDelayedExpansion')
    if ($env:AIIM_DATA_DIR) { $lines += 'if not defined AIIM_DATA_DIR set "AIIM_DATA_DIR=%~dp0..\.."' }   # the folder chosen now is the one aiim uses later
    Set-Content -LiteralPath "$cmd$part" -Encoding ASCII -Value ($lines + "`"$node`" `"%~dp0..\aiim.mjs`" %*")
    if (-not (Test-Path -LiteralPath $cmd -PathType Leaf) -or (Get-FileHash -LiteralPath $cmd).Hash -ne (Get-FileHash -LiteralPath "$cmd$part").Hash) {
      $global:LASTEXITCODE = 1
      & $run $kit --replace "$cmd$part" $cmd
      if ($LASTEXITCODE -ne 0) { throw "Could not write $cmd" }
    }
  } finally { Remove-Item -LiteralPath $new, "$own$part", "$cmd$part" -Force -ErrorAction SilentlyContinue }   # also after Ctrl+C or a lost connection: half a download is up to 90 MB

  # First in PATH, and only once: installed into another folder in between, that one would be found instead
  function Add-First($list) { "$bin;" + (($list -split ';' | Where-Object { $_ -ne $bin }) -join ';') }
  $env:PATH = Add-First $env:PATH
  try {
    $key = Get-Item -LiteralPath 'HKCU:\Environment'; $mine = $key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
    if ((Add-First $mine) -ne $mine) { Set-ItemProperty -LiteralPath 'HKCU:\Environment' -Name Path -Type $(if ($mine) { $key.GetValueKind('Path') } else { 'ExpandString' }) -Value (Add-First $mine) }
    [Environment]::SetEnvironmentVariable('AIIM_PATH_CHANGED', $null, 'User')   # tells Explorer, so that new windows see the new PATH. Every time: the last run may have been closed right before this line
  } catch { $typed = $cmd -replace "'", "''"; Write-Host "Could not add aiim to your PATH. In a new window, type: & '$typed'" }
  Write-Host "aiim $version is ready."
}
Install-Aiim
