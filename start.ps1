param([ValidateRange(1, 65535)][int]$Port = 3190)

& (Join-Path $PSScriptRoot 'start-all.ps1') -OnlyChat -Port $Port
