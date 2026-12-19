$ErrorActionPreference = 'Stop'
Push-Location (Resolve-Path (Join-Path $PSScriptRoot '../..'))
try {
    if (!(Test-Path 'client/dist/crm/browser/index.html') -or !(Test-Path 'server/dist/index.js')) {
        throw 'Сначала соберите клиент и сервер'
    }
    New-Item -ItemType Directory -Force .deploy-tmp | Out-Null
    $file = '.deploy-tmp/pilot.tgz'
    tar.exe -czf $file --exclude '*.map' --exclude 'invoices' --exclude 'labels' --exclude 'legacy-data.sql' --exclude 'oneoff' --exclude 'sw.js' server/package.json server/package-lock.json server/dist client/dist/crm/browser
    if ($LASTEXITCODE) { throw 'Не удалось упаковать стенд' }
    $list = tar.exe -tzf $file
    if ($LASTEXITCODE -or ($list -match '(^|/)(\.env|credentials.json|invoices|labels|legacy-data.sql|oneoff|uploads|node_modules)(/|$)|\.(pdf|webp|map)$')) {
        throw 'Недопустимое содержимое релиза'
    }
    (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash.ToLowerInvariant()
} finally {
    Pop-Location
}
