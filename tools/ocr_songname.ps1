# 批量 OCR（Windows 自带 Windows.Media.Ocr，不装任何第三方依赖）
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File ocr_songname.ps1 -InFile in.json -OutFile out.json
#   in.json  : {"images": ["C:\\...\\a.png", ...]}
#   out.json : {"engine": "zh-Hans-CN", "items": [{"i": 0, "text": "..."}], "error": ""}
#
# 为什么要「一次进程识别多张」：PowerShell + WinRT 的启动开销约 300~500ms，
# 一场 8~30 首歌若每张图起一次进程，光启动就要十几秒；批量后只在开头付一次。
param(
  [Parameter(Mandatory = $true)][string]$InFile,
  [Parameter(Mandatory = $true)][string]$OutFile
)

$ErrorActionPreference = 'Stop'

$result = @{ engine = ''; items = @(); error = '' }

function Await($op, $t) {
  $task = $script:asTask.MakeGenericMethod($t).Invoke($null, @($op))
  $task.Wait(-1) | Out-Null
  $task.Result
}

try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
  [Windows.Globalization.Language, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
  [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
  [Windows.Storage.StorageFile, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null

  $script:asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
      $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
      $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]

  $raw = [System.IO.File]::ReadAllText($InFile, [System.Text.Encoding]::UTF8)
  $spec = $raw | ConvertFrom-Json

  # 优先中文识别；机器没装中文包时再按可用语言列表挑，最后才退回用户配置
  # （用户配置在英文系统上会是 en-US —— 那种引擎读中文歌名只会全空，必须避开）。
  $engine = $null
  $avail = @([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages |
             ForEach-Object { $_.LanguageTag })
  foreach ($tag in @('zh-Hans-CN', 'zh-Hans', 'zh-CN')) {
    try {
      $lg = New-Object Windows.Globalization.Language $tag
      $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lg)
      if ($engine) { $result.engine = $tag; break }
    } catch { }
  }
  if (-not $engine) {
    foreach ($t in $avail) {
      if ($t -like 'zh*') {
        try {
          $lg = New-Object Windows.Globalization.Language $t
          $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lg)
          if ($engine) { $result.engine = $t; break }
        } catch { }
      }
    }
  }
  if (-not $engine) {
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
    if ($engine) { $result.engine = 'profile' }
  }
  if (-not $engine) { throw ('系统没有可用的 OCR 语言包（可用：' + ($avail -join ',') + '）') }

  $items = @()
  $idx = 0
  foreach ($p in @($spec.images)) {
    $text = ''
    try {
      $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync([string]$p)) ([Windows.Storage.StorageFile])
      $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
      $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
      $bmp = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
      $res = Await ($engine.RecognizeAsync($bmp)) ([Windows.Media.Ocr.OcrResult])
      $text = [string]$res.Text
      $bmp.Dispose()
      $stream.Dispose()
      $items += @{ i = $idx; text = $text }
    } catch {
      $items += @{ i = $idx; text = ''; err = $_.Exception.Message }
    }
    $idx++
  }
  $result.items = $items
} catch {
  $result.error = $_.Exception.Message
}

$json = $result | ConvertTo-Json -Depth 6 -Compress
$enc = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($OutFile, $json, $enc)
