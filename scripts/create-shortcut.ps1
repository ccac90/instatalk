# 바탕화면에 InstaTalk 바로가기를 만든다.
# 실행: npm run shortcut
$root = Split-Path -Parent $PSScriptRoot
$electron = Join-Path $root 'node_modules\electron\dist\electron.exe'
if (-not (Test-Path $electron)) { Write-Error "Electron이 설치되어 있지 않습니다. 먼저 'npm install' 을 실행하세요."; exit 1 }

$desktop = [Environment]::GetFolderPath('Desktop')
$lnk = Join-Path $desktop 'InstaTalk.lnk'
$shell = New-Object -ComObject WScript.Shell
$s = $shell.CreateShortcut($lnk)
$s.TargetPath = $electron
$s.Arguments = '"' + $root + '"'
$s.WorkingDirectory = $root
$s.IconLocation = (Join-Path $root 'assets\icon.ico') + ',0'
$s.Description = '인스타그램 DM을 카카오톡 PC처럼'
$s.Save()
"바로가기를 만들었습니다: $lnk"
