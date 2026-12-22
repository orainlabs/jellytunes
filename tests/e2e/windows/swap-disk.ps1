# Mounts one of the two named virtual disks of the two-device spec on a drive
# letter, creating it the first time. With -Letter omitted it only unmounts.
# GitHub runners only: diskpart acts solely on the VHD files this script names.
param([Parameter(Mandatory)][ValidateSet('first', 'second')][string]$Name,
      [ValidatePattern('^[D-Z]$')][string]$Letter,
      [ValidateSet('fat32', 'exfat')][string]$FileSystem = 'exfat')
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or -not $env:RUNNER_TEMP) {
  throw 'Refusing to create or format a disk outside a GitHub Actions runner.'
}

$vhd = Join-Path $env:RUNNER_TEMP "jt-swap-$Name.vhd"
if (-not (Test-Path $vhd)) {
  $script = Join-Path $env:RUNNER_TEMP "jt-swap-$Name.diskpart"
  @"
create vdisk file="$vhd" maximum=256 type=expandable
select vdisk file="$vhd"
attach vdisk
create partition primary
format fs=$FileSystem quick label=JT$($Name.ToUpper())
detach vdisk
"@ | Set-Content -Encoding ascii $script
  diskpart /s $script
  if ($LASTEXITCODE -ne 0) { throw "diskpart failed with exit code $LASTEXITCODE" }
}

if ((Get-DiskImage -ImagePath $vhd).Attached) { Dismount-DiskImage -ImagePath $vhd | Out-Null }
if (-not $Letter) { return }
if (Test-Path "${Letter}:\") { throw "Drive ${Letter}: is already in use." }
Mount-DiskImage -ImagePath $vhd -NoDriveLetter | Out-Null
$partition = Get-DiskImage -ImagePath $vhd | Get-Disk | Get-Partition | Select-Object -First 1
$partition | Add-PartitionAccessPath -AccessPath "${Letter}:\"
if (-not (Test-Path "${Letter}:\")) { throw "Drive ${Letter}: did not appear." }
