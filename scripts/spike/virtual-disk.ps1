# Creates a virtual disk, formats it and mounts it on a drive letter. CI only.
# diskpart's script mode stops at the first error, and every command after
# `select vdisk` acts on the disk this run created.
param([Parameter(Mandatory)][ValidateSet('fat32', 'exfat')][string]$FileSystem,
      [Parameter(Mandatory)][string]$Letter)
$ErrorActionPreference = 'Stop'
if ($env:CI -ne 'true') { throw 'Refusing to create or format a disk outside CI.' }
if (Test-Path "${Letter}:\") { throw "Drive ${Letter}: is already in use." }

$vhd = Join-Path $env:RUNNER_TEMP "jt-$FileSystem.vhd"
$script = Join-Path $env:RUNNER_TEMP "jt-$FileSystem.diskpart"
@"
create vdisk file="$vhd" maximum=512 type=expandable
select vdisk file="$vhd"
attach vdisk
create partition primary
format fs=$FileSystem quick label=JT$($FileSystem.ToUpper())
assign letter=$Letter
"@ | Set-Content -Encoding ascii $script
diskpart /s $script
if ($LASTEXITCODE -ne 0) { throw "diskpart failed with exit code $LASTEXITCODE" }

$volume = Get-Volume -DriveLetter $Letter
Write-Host "Mounted ${Letter}: as $($volume.FileSystem), $($volume.Size) bytes, type $($volume.DriveType)"
'probe' | Set-Content "${Letter}:\probe.txt"
if ((Get-Content "${Letter}:\probe.txt") -ne 'probe') { throw 'Read back failed.' }
