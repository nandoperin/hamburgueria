# Gera o APK assinado da impressora Android e copia para public/downloads.
#
# Rodar no PowerShell, na pasta do projeto:
#   powershell -ExecutionPolicy Bypass -File scripts\gerar-apk-impressora.ps1
#
# Na primeira vez o sdkmanager mostra as licencas do Android SDK: leia e
# responda "y". A senha da assinatura e lida do arquivo protegido pelo Windows
# (DPAPI) em ~/.pointburger e so existe na memoria deste processo: nada e
# impresso nem gravado.

$ErrorActionPreference = 'Stop'

$projeto = Split-Path -Parent $PSScriptRoot
$base    = Join-Path $env:USERPROFILE '.pointburger'
$tools   = Join-Path $base 'tools'
$sdk     = Join-Path $tools 'android-sdk'
$gradle  = Join-Path $tools 'gradle-8.14.5\bin\gradle.bat'
$sdkman  = Join-Path $sdk 'cmdline-tools\latest\bin\sdkmanager.bat'
$jks     = Join-Path $base 'pointburger-printer-release.jks'
$cofre   = Join-Path $base 'android-signing-password.dpapi'
$android = Join-Path $projeto 'android-printer'

foreach ($f in @($gradle, $sdkman, $jks, $cofre)) {
  if (-not (Test-Path $f)) { throw "Nao encontrado: $f" }
}

$env:ANDROID_HOME = $sdk
$env:ANDROID_SDK_ROOT = $sdk

# 1. Partes do SDK que a compilacao usa (so baixa na primeira vez).
if (-not (Test-Path (Join-Path $sdk 'platforms\android-35'))) {
  Write-Host '== Licencas do Android SDK (leia e responda y) =='
  & $sdkman --sdk_root=$sdk --licenses
  Write-Host '== Baixando plataforma 35 e build-tools =='
  & $sdkman --sdk_root=$sdk 'platforms;android-35' 'build-tools;35.0.0' 'platform-tools'
}

# 2. local.properties aponta para o SDK (arquivo fora do git).
$sdkProp = $sdk.Replace('\', '\\').Replace(':', '\:')
Set-Content -Path (Join-Path $android 'local.properties') -Value "sdk.dir=$sdkProp" -Encoding ascii

# 3. Senha da assinatura, so em memoria.
$seguro = Get-Content $cofre | ConvertTo-SecureString
$senha  = [System.Net.NetworkCredential]::new('', $seguro).Password

# O alias da chave sai do proprio keystore.
$keytool = Join-Path (Split-Path -Parent (Get-Command java).Source) 'keytool.exe'
$lista = & $keytool -list -keystore $jks -storepass $senha 2>$null
$alias = ($lista | Where-Object { $_ -match 'PrivateKeyEntry' } | Select-Object -First 1) -replace ',.*$', ''
if (-not $alias) { throw 'Nao consegui ler o alias do keystore (senha ou arquivo).' }

$env:PB_KEYSTORE_PATH     = $jks
$env:PB_KEYSTORE_PASSWORD = $senha
$env:PB_KEY_ALIAS         = $alias.Trim()
$env:PB_KEY_PASSWORD      = $senha

try {
  Write-Host '== Compilando o APK =='
  Push-Location $android
  & $gradle --no-daemon -q assembleRelease
  if ($LASTEXITCODE -ne 0) { throw "Gradle falhou ($LASTEXITCODE)" }
} finally {
  Pop-Location
  Remove-Item Env:PB_KEYSTORE_PASSWORD, Env:PB_KEY_PASSWORD -ErrorAction SilentlyContinue
  $senha = $null
}

# 4. Copia para o download do servidor, com o SHA-256 no formato de sempre.
$apk = Join-Path $android 'app\build\outputs\apk\release\app-release.apk'
if (-not (Test-Path $apk)) { throw "APK nao gerado: $apk" }
$destino = Join-Path $projeto 'public\downloads\PointBurger-Impressora.apk'
Copy-Item $apk $destino -Force
$hash = (Get-FileHash $destino -Algorithm SHA256).Hash.ToLower()
Set-Content -Path "$destino.sha256" -Value "$hash  PointBurger-Impressora.apk" -Encoding ascii

Write-Host ''
Write-Host "APK pronto: $destino"
Write-Host "SHA-256:    $hash"
