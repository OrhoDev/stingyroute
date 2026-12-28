# StingyRoute installer for Windows. In PowerShell: irm https://orhodev.github.io/stingyroute/install.ps1 | iex
# Uses your Node.js when it is version 20 or newer. Otherwise it downloads the official one into .stingyroute in your user
# folder, checks it, and changes nothing else: no admin rights, no PATH edits. Then it runs "stingyroute setup", which asks
# before it does anything.
& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  $version = 'v24.24.0'
  $sums = @{
    'x64'   = '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc'
    'arm64' = 'e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f'
  }
  $homeDir = if ($env:STINGYROUTE_HOME) { $env:STINGYROUTE_HOME } else { Join-Path $env:USERPROFILE '.stingyroute' }
  $package = if ($env:STINGYROUTE_PACKAGE) { $env:STINGYROUTE_PACKAGE } else { 'stingyroute@latest' }
  $oldPath = $env:PATH
  $oldSelf = $env:STINGYROUTE_SELF
  $oldNotifier = $env:npm_config_update_notifier

  function Test-UsableNode {
    $node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $npx = Get-Command npx.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $node -or -not $npx) { return $false }
    try { return [int]((& $node.Source -v).TrimStart('v').Split('.')[0]) -ge 20 } catch { return $false }
  }

  function Install-PrivateNode {
    $machine = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
    $arch = switch ($machine) { 'AMD64' { 'x64' } 'ARM64' { 'arm64' } default { throw 'there is no Node.js for this version of Windows. StingyRoute needs 64-bit Windows.' } }
    $nodeDir = Join-Path $homeDir "node-$version"
    if (-not (Test-Path -LiteralPath (Join-Path $nodeDir 'npx.cmd'))) {
      Write-Host "Node.js 20 or newer was not found. Downloading it into $homeDir (about 35 MB)..."
      $name = "node-$version-win-$arch"
      $tmp = Join-Path $homeDir ('download-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
      New-Item -ItemType Directory -Force -Path $tmp | Out-Null
      try {
        $zip = Join-Path $tmp 'node.zip'
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
        try { Invoke-WebRequest -UseBasicParsing -Uri "https://nodejs.org/dist/$version/$name.zip" -OutFile $zip }
        catch { throw 'the download failed. Check your connection and run this again.' }
        $sha = [Security.Cryptography.SHA256]::Create()
        $stream = [IO.File]::OpenRead($zip)
        try { $actual = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '').ToLower() } finally { $stream.Dispose() }
        if ($actual -ne $sums[$arch]) { throw "the download does not match Node.js's checksum, so it was not used." }
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        [IO.Compression.ZipFile]::ExtractToDirectory($zip, $tmp)
        if (Test-Path -LiteralPath $nodeDir) { Move-Item -LiteralPath $nodeDir -Destination (Join-Path $tmp 'broken') }
        Move-Item -LiteralPath (Join-Path $tmp $name) -Destination $nodeDir
      } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    }
    # Without Node.js on PATH there is no npx, so later commands go through this file.
    $self = if ($env:STINGYROUTE_HOME) { Join-Path $homeDir 'stingyroute' } else { '~\.stingyroute\stingyroute' }
    $lines = '@echo off', 'setlocal', 'set "npm_config_update_notifier=false"', "set `"PATH=%~dp0node-$version;%PATH%`"", "set `"STINGYROUTE_SELF=$self`"", "call `"%~dp0node-$version\npx.cmd`" -y stingyroute@latest %*"
    [IO.File]::WriteAllText((Join-Path $homeDir 'stingyroute.cmd'), ($lines -join "`r`n") + "`r`n", (New-Object Text.UTF8Encoding $false))
    $env:PATH = "$nodeDir;$env:PATH"
    $env:STINGYROUTE_SELF = $self
  }

  try {
    if (-not (Test-UsableNode)) { Install-PrivateNode }
    # npx.cmd and not npx, because Windows may block npx.ps1.
    $npx = (Get-Command npx.cmd -CommandType Application | Select-Object -First 1).Source
    $ErrorActionPreference = 'Continue'
    $env:npm_config_update_notifier = 'false'
    Push-Location -LiteralPath $env:USERPROFILE
    try { & $npx -y "--package=$package" stingyroute setup @args } finally { Pop-Location }
  } catch {
    Write-Host "StingyRoute: $($_.Exception.Message)" -ForegroundColor Red
  } finally {
    $env:PATH = $oldPath
    $env:STINGYROUTE_SELF = $oldSelf
    $env:npm_config_update_notifier = $oldNotifier
  }
} @args
