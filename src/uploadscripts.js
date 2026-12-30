// What file uploads (uploads.js) run inside a server, for Linux (sh) and Windows
// (Windows PowerShell 5.1). Both take the same lines on stdin and answer the same way.
//
//   info   <user>                  folder=<suggested folder>
//   start  <id> <KB needed>        temp=<folder for the pieces>
//          <folder>                <n>=file | other      (names that already exist)
//          <name>, one per line
//   work   <id>                    <n>=ok | exists | other | busy | full | failed <reason>
//          <folder>
//          <n> <size before> <size after> <first piece> <last piece> <pieces per block>
//              <name, or "-" while more is coming> <1 = replace>, one line per file
//   clean  <id>
//
// Anything that stops the whole command comes back as error=<code> [detail].
// Folders, names, users and reasons are base64: Proxmox garbles everything but ASCII.
//
// The pieces lie in a folder only the administrator can open. They are put together in a
// hidden file next to the target, so the last step is only a rename: a half-finished file
// never appears under its real name. Every command may run twice (see agent.js).

const TEMP = 'pve-panel-upload-';

// ---- Linux ----------------------------------------------------------------------------
// Plain sh with coreutils or BusyBox. No "${…}": it would end up in the template string.

const SH = String.raw`
export LC_ALL=C
umask 077
text() { printf %s "$1" | base64 -d; }
code() { printf %s "$1" | base64 | tr -d '\n'; }
clean() {
  folder=$(cat "$1/folder" 2> /dev/null) && rm -f -- "$folder/.$(basename "$1")-"*
  rm -rf -- "$1"
}
`;

const LINUX = {
  // The home of the user the server was set up with, else of the first normal user
  info: String.raw`
missing=
for tool in base64 df flock gzip stat truncate; do command -v $tool > /dev/null || missing="$missing $tool"; done
[ -z "$missing" ] || { echo "error=tools$missing"; exit; }
# SELinux on Red Hat systems: folders look missing or writable to the agent, so really try
if grep -qs qemu_ga /proc/self/attr/current; then
  mkdir -p /var/lib/${TEMP}check 2> /dev/null && rmdir /var/lib/${TEMP}check || { echo error=selinux; exit; }
fi
read -r user; user=$(text "$user")
folder=/root; found=
while IFS=: read -r name x uid x x home x; do
  [ -d "$home" ] || continue
  if [ "$name" = "$user" ]; then folder=$home; break; fi
  if [ -z "$found" ] && [ "$uid" -ge 1000 ] && [ "$uid" -lt 60000 ]; then found=1; folder=$home; fi
done < /etc/passwd
echo "folder=$(code "$folder")"
`,

  start: String.raw`
read -r id need
read -r folder; folder=$(text "$folder")
if [ ! -d "$folder" ]; then
  if [ -e "$folder" ]; then echo error=notfolder; else echo error=missing; fi
  exit
fi
[ -w "$folder" ] || { echo error=readonly; exit; }
set -f; set -- $(df -Pk "$folder" | tail -n 1); set +f
case $4 in
  '' | *[!0-9]*) ;;
  *) [ "$4" -ge "$need" ] || { echo "error=full $4"; exit; } ;;
esac
# Left over from uploads that never ended, e.g. because the panel was restarted
find /var/lib -maxdepth 1 -type d -name '${TEMP}*' -mtime +1 2> /dev/null | while read -r old; do (clean "$old"); done
temp=/var/lib/${TEMP}$id
mkdir -p "$temp" && printf %s "$folder" > "$temp/folder" || exit
echo "temp=$(code "$temp")"
n=0
while read -r name; do
  target=$folder/$(text "$name")
  if [ -L "$target" ] || [ -f "$target" ]; then echo "$n=file"; elif [ -e "$target" ]; then echo "$n=other"; fi
  n=$((n + 1))
done
`,

  // Root works here in a folder that may belong to someone else, who could swap the
  // unfinished file for a link and have root write elsewhere. So the file is created
  // new, recognised by its inode later on, and only touched through the open handle.
  work: String.raw`
read -r id
read -r folder; folder=$(text "$folder")
temp=/var/lib/${TEMP}$id
exec 9> "$temp/lock"
flock 9
file=/proc/self/fd/3
work() {
  [ ! -e "$temp/$n.done" ] || return 0
  part=$folder/.${TEMP}$id-$n
  if [ -e "$temp/$n.inode" ]; then exec 3< "$part"
  else set -C; exec 3> "$part"; set +C; stat -L -c %d:%i $file > "$temp/$n.inode"; fi
  [ "$(stat -L -c %d:%i $file)" = "$(cat "$temp/$n.inode")" ] || { echo 'the unfinished file was replaced' >&2; return 1; }
  size=$(stat -L -c %s $file)
  if [ "$size" -ne "$to" ]; then
    [ "$size" -ge "$from" ] || { echo 'the unfinished file is too short' >&2; return 1; }
    truncate -s "$from" $file || return 1
    set --
    while [ "$first" -le "$last" ]; do set -- "$@" "$temp/$n-$first"; first=$((first + 1)); done
    cat "$@" | gzip -dc >> $file || return 1
    [ "$(stat -L -c %s $file)" -eq "$to" ] || { echo 'the size is not right' >&2; return 1; }
    rm -f "$@"
  fi
  [ "$name" != - ] || return 0
  target=$folder/$(text "$name")
  owner=$(stat -L -c %u:%g "$folder")
  mode=644
  if [ -L "$target" ] || [ -f "$target" ]; then
    [ "$replace" = 1 ] || return 10
    if [ -L "$target" ]; then rm -f "$target"
    else owner=$(stat -c %u:%g "$target"); mode=$(stat -c %a "$target"); fi
  elif [ -e "$target" ]; then return 11; fi
  chown "$owner" $file; chmod "$mode" $file
  mv -f "$part" "$target" || return 1
  : > "$temp/$n.done"
}
while read -r n from to first last pieces name replace; do
  (work) < /dev/null 2> "$temp/reason"
  case $? in
    0) echo "$n=ok" ;;
    10) echo "$n=exists" ;;
    11) echo "$n=other" ;;
    *) if grep -q 'No space left' "$temp/reason"; then echo "$n=full"
       else echo "$n=failed $(code "$(tail -n 1 "$temp/reason")")"; fi ;;
  esac
done
`,

  clean: String.raw`
read -r id
clean "/var/lib/${TEMP}$id"
`,
};

// ---- Windows --------------------------------------------------------------------------
// The pieces go to the local application data of SYSTEM, where normal users can't write.

const PS = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$lines = @([Console]::In.ReadToEnd() -split '\r?\n')
$private = [Environment]::GetFolderPath('LocalApplicationData', 'Create')
function Text($s) { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($s)) }
function Code($s) { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$s)) }
function At($folder, $name) { [IO.Path]::Combine($folder, $name) }
function Clean($temp) {
  $note = At $temp 'folder'
  if ([IO.File]::Exists($note)) {
    $folder = [IO.File]::ReadAllText($note)
    if ([IO.Directory]::Exists($folder)) {
      foreach ($part in [IO.Directory]::GetFiles($folder, ".$([IO.Path]::GetFileName($temp))-*")) { [IO.File]::Delete($part) }
    }
  }
  if ([IO.Directory]::Exists($temp)) { [IO.Directory]::Delete($temp, $true) }
}
`;

const WINDOWS = {
  // Downloads of the person who is signed in, else of the last one who was
  info: String.raw`
$people = @(Get-CimInstance Win32_UserProfile -Filter 'Special=FALSE' |
  Where-Object { $_.LocalPath -and $_.SID -match '^S-1-(5-21|12-1)-' } | Sort-Object Loaded, LastUseTime -Descending)
$folders = @($people | ForEach-Object { At $_.LocalPath 'Downloads' }) + (At $env:PUBLIC 'Downloads') + "$env:SystemDrive\"
"folder=$(Code ($folders | Where-Object { [IO.Directory]::Exists($_) } | Select-Object -First 1))"
`,

  start: String.raw`
$id, $need = $lines[0] -split ' '
$folder = Text $lines[1]
if (-not [IO.Directory]::Exists($folder)) {
  if ([IO.File]::Exists($folder)) { 'error=notfolder' } else { 'error=missing' }
  exit
}
$free = [long]((New-Object IO.DriveInfo ([IO.Path]::GetPathRoot($folder))).AvailableFreeSpace / 1KB)
if ($free -lt [long]$need) { "error=full $free"; exit }
# Left over from uploads that never ended, e.g. because the panel was restarted
foreach ($old in [IO.Directory]::GetDirectories($private, '${TEMP}*')) {
  if ([IO.Directory]::GetLastWriteTimeUtc($old) -lt [DateTime]::UtcNow.AddDays(-2)) { try { Clean $old } catch { } }
}
$temp = At $private "${TEMP}$id"
[void][IO.Directory]::CreateDirectory($temp)
# Only SYSTEM and administrators may read them; by ID, because their names are translated
icacls $temp /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
[IO.File]::WriteAllText((At $temp 'folder'), $folder)
"temp=$(Code $temp)"
for ($n = 0; $n -lt $lines.Count - 2; $n++) {
  if (-not $lines[$n + 2]) { continue }
  $target = At $folder (Text $lines[$n + 2])
  if ([IO.File]::Exists($target)) { "$n=file" } elseif ([IO.Directory]::Exists($target)) { "$n=other" }
}
`,

  // Virus scanners like to open a file that has just been written: a file in use is
  // tried again for a moment.
  work: String.raw`
$id = $lines[0]
$folder = Text $lines[1]
$temp = At $private "${TEMP}$id"
for ($try = 1; ; $try++) {
  try { $lock = [IO.File]::Open((At $temp 'lock'), 'OpenOrCreate', 'ReadWrite', 'None'); break }
  catch { if ($try -ge 100) { throw }; Start-Sleep -Milliseconds 300 }
}
foreach ($line in $lines | Select-Object -Skip 2 | Where-Object { $_ }) {
  $n, $from, $to, $first, $last, $pieces, $name, $replace = $line -split ' '
  $part = At $folder ".${TEMP}$id-$n"
  $done = At $temp "$n.done"
  for ($try = 1; ; $try++) {
    $answer = 'ok'
    try {
      if ([IO.File]::Exists($done)) { break }
      $file = [IO.File]::Open($part, 'OpenOrCreate', 'ReadWrite', 'None')
      try {
        if ($file.Length -ne [long]$to) {
          if ($file.Length -lt [long]$from) { throw 'The unfinished file is too short' }
          $file.SetLength([long]$from)
          [void]$file.Seek(0, 'End')
          $i = [int]$first
          foreach ($count in $pieces -split ',') {
            $block = New-Object IO.MemoryStream
            for ($end = $i + [int]$count; $i -lt $end; $i++) {
              $bytes = [IO.File]::ReadAllBytes((At $temp "$n-$i"))
              $block.Write($bytes, 0, $bytes.Length)
            }
            $block.Position = 0
            $unpacked = New-Object IO.Compression.GZipStream($block, [IO.Compression.CompressionMode]::Decompress)
            $unpacked.CopyTo($file)
            $unpacked.Dispose()
          }
          if ($file.Length -ne [long]$to) { throw 'The size is not right' }
        }
      } finally { $file.Dispose() }
      for ($i = [int]$first; $i -le [int]$last; $i++) { [IO.File]::Delete((At $temp "$n-$i")) }
      if ($name -eq '-') { break }
      $target = At $folder (Text $name)
      if ([IO.Directory]::Exists($target)) { $answer = 'other'; break }
      if (-not [IO.File]::Exists($target)) { [IO.File]::Move($part, $target) }
      elseif ($replace -eq '1') { [IO.File]::Replace($part, $target, [NullString]::Value) }
      else { $answer = 'exists'; break }
      [IO.File]::WriteAllText($done, '')
      break
    } catch {
      $e = $_.Exception
      while ($e.InnerException) { $e = $e.InnerException }
      $win32 = $e.HResult -band 0xFFFF
      if ($win32 -in 32, 33, 1175) { $answer = 'busy' }
      elseif ($win32 -in 39, 112) { $answer = 'full' }
      else { $answer = "failed $(Code $e.Message)" }
      if ($answer -ne 'busy' -or $try -ge 5) { break }
      Start-Sleep -Milliseconds 500
    }
  }
  "$n=$answer"
}
`,

  clean: String.raw`
Clean (At $private "${TEMP}$($lines[0])")
`,
};

/** The program and its arguments for `agentExec`; `what` is info, start, work or clean. */
export function uploadCommand(what, windows) {
  if (!windows) return ['/bin/sh', '-c', `# pve-panel upload: ${what}${SH}${LINUX[what]}`];
  const script = `# pve-panel upload: ${what}${PS}try {${WINDOWS[what]}} catch { "error=failed $(Code $_)" }`;
  return ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
}
