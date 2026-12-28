$ErrorActionPreference = 'Stop'
$root = 'D:\jet\code\js\dsh-subagent-atomcode\demo'
New-Item -ItemType Directory -Force -Path "$root\audio" | Out-Null
$items = Get-Content "$root\narration.json" -Raw -Encoding UTF8 | ConvertFrom-Json
Add-Type -AssemblyName System.Speech
foreach ($it in $items) {
  $synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
  $synth.SelectVoice('Microsoft Huihui Desktop')
  $synth.Rate = [int]$it.rate
  $out = Join-Path $root ("audio\scene{0}.wav" -f $it.scene)
  $synth.SetOutputToWaveFile($out)
  $synth.Speak($it.text)
  $synth.Dispose()
  Write-Output ("wrote " + $out)
}
