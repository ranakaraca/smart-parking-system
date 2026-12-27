<#
.SYNOPSIS
  End-to-end smoke test for the Smart Parking API (plan step 8).

.DESCRIPTION
  Runs the main customer flow plus the security / business rules against a running API:
  register -> login -> QR resolve -> reserve -> pay -> extend -> exit check -> end session,
  exit leave (camera ends the session, fine created) -> pay fine, plus support requests and host actions.
  Needs DEMO_MODE=true on the API (uses simulatedMinutes).

  Each run creates 2 new test customers (random email + plate) and 1 host vehicle.
  It leaves the parking map as it found it (reservation cancelled, session ended).
  There is no delete-user endpoint, so the test users stay in the database.

.EXAMPLE
  .\scripts\smoke-test.ps1
  .\scripts\smoke-test.ps1 -BaseUrl http://<EC2_PUBLIC_IP> -HostPin 1234 -DeviceKey abc123
#>
param(
    [string]$BaseUrl = "http://localhost:8080",
    [string]$HostPin = "1234",
    [string]$DeviceKey = ""          # value of DEVICE_API_KEY in .env; device test is skipped if empty
)

$ErrorActionPreference = "Stop"
$BaseUrl = $BaseUrl.TrimEnd('/')
$script:passed = 0
$script:failed = 0

# ---------------------------------------------------------------- helpers

function Invoke-Api {
    param([string]$Method, [string]$Path, $Body = $null, [string]$Token = "", [hashtable]$Headers = @{})
    $h = @{} + $Headers
    if ($Token) { $h["Authorization"] = "Bearer $Token" }
    $req = @{ Method = $Method; Uri = "$BaseUrl$Path"; Headers = $h; UseBasicParsing = $true; ContentType = "application/json" }
    if ($null -ne $Body) { $req["Body"] = ($Body | ConvertTo-Json -Depth 5 -Compress) }
    try {
        $r = Invoke-WebRequest @req
        $status = [int]$r.StatusCode
        $content = $r.Content
        # PowerShell 5.1 returns byte[] for content types it doesn't know (e.g. actuator's vnd.spring-boot...+json)
        if ($content -is [byte[]]) { $content = [Text.Encoding]::UTF8.GetString($content) }
    } catch {
        if ($null -eq $_.Exception.Response) {
            Write-Host "Cannot reach $BaseUrl - is the API running?" -ForegroundColor Red
            exit 2
        }
        $status = [int]$_.Exception.Response.StatusCode
        $content = $_.ErrorDetails.Message
    }
    $data = $null
    if ($content) { try { $data = $content | ConvertFrom-Json } catch { $data = $content } }
    return [pscustomobject]@{ Status = $status; Data = $data }
}

function Check {
    param([string]$Name, $Res, [int[]]$Expect, [scriptblock]$Also = $null)
    $ok = $Expect -contains $Res.Status
    $why = "HTTP $($Res.Status), expected $($Expect -join '/')"
    if ($ok -and $Also) {
        try { $ok = [bool](& $Also $Res.Data) } catch { $ok = $false }
        if (-not $ok) { $why = "HTTP $($Res.Status) but response content was wrong" }
    }
    if ($ok) {
        $script:passed++
        Write-Host "  PASS  $Name" -ForegroundColor Green
    } else {
        $script:failed++
        Write-Host "  FAIL  $Name  ($why)" -ForegroundColor Red
        if ($Res.Data) { Write-Host "        $($Res.Data | ConvertTo-Json -Depth 5 -Compress)" -ForegroundColor DarkGray }
    }
}

function Section([string]$Title) { Write-Host "`n== $Title" -ForegroundColor Cyan }

$rand  = Get-Random -Minimum 100000 -Maximum 999999
$plateA = "TA$rand"
$plateB = "TB$rand"
$emailA = "smoke.a.$rand@example.com"
$emailB = "smoke.b.$rand@example.com"
$password = "Test-pass-$rand"

Write-Host "Smoke test against $BaseUrl  (test plates $plateA / $plateB)"

# ---------------------------------------------------------------- 1. health + map

Section "Health and map"
Check "GET /actuator/health is UP" (Invoke-Api GET "/actuator/health") 200 { param($d) $d.status -eq "UP" }
$spotsRes = Invoke-Api GET "/api/spots"
Check "GET /api/spots returns 61 spots" $spotsRes 200 { param($d) $d.summary.total -eq 61 }

$free = @($spotsRes.Data.spots | Where-Object { $_.status -eq "available" -and $_.id -notin @("P37", "P38") })
if ($free.Count -lt 2) {
    Write-Host "Need at least 2 available spots (found $($free.Count)). Free some up or call POST /api/host/reset." -ForegroundColor Red
    exit 1
}
$spot1 = $free[0].id
$spot2 = $free[1].id
Write-Host "  using spots $spot1 (parking) and $spot2 (reservation)"

# ---------------------------------------------------------------- 2. auth

Section "Auth"
$reg = Invoke-Api POST "/api/auth/register" @{ firstName = "Smoke"; lastName = "A"; email = $emailA; plate = $plateA; password = $password; paymentMethod = "card" }
Check "register customer A" $reg 201 { param($d) $d.token }
$tokenA = $reg.Data.token

Check "register with same email -> 409" (Invoke-Api POST "/api/auth/register" @{ firstName = "X"; lastName = "Y"; email = $emailA; plate = "TX$rand"; password = $password; paymentMethod = "card" }) 409
Check "register with same plate -> 409" (Invoke-Api POST "/api/auth/register" @{ firstName = "X"; lastName = "Y"; email = "other.$emailA"; plate = $plateA; password = $password; paymentMethod = "card" }) 409
Check "register with short password -> 400" (Invoke-Api POST "/api/auth/register" @{ firstName = "X"; lastName = "Y"; email = "short.$emailA"; plate = "TS$rand"; password = "123"; paymentMethod = "card" }) 400

$regB = Invoke-Api POST "/api/auth/register" @{ firstName = "Smoke"; lastName = "B"; email = $emailB; plate = $plateB; password = $password; paymentMethod = "cash" }
Check "register customer B" $regB 201 { param($d) $d.token }
$tokenB = $regB.Data.token

Check "login A" (Invoke-Api POST "/api/auth/login" @{ email = $emailA; password = $password }) 200 { param($d) $d.token }
Check "login with wrong password -> 401" (Invoke-Api POST "/api/auth/login" @{ email = $emailA; password = "wrong-password" }) 401
Check "profile without token -> 401" (Invoke-Api GET "/api/customer/profile") 401
Check "profile A shows own plate" (Invoke-Api GET "/api/customer/profile" -Token $tokenA) 200 { param($d) $d.plate -eq $plateA }

Check "host login with wrong PIN -> 401" (Invoke-Api POST "/api/host/login" @{ pin = "wrong-$HostPin" }) 401
$hostRes = Invoke-Api POST "/api/host/login" @{ pin = $HostPin }
Check "host login" $hostRes 200 { param($d) $d.token }
$hostToken = $hostRes.Data.token

# ---------------------------------------------------------------- 3. QR + reservations

Section "QR and reservations"
Check "QR resolve '$spot1' -> canProceed" (Invoke-Api GET "/api/qr/resolve?code=$spot1" -Token $tokenA) 200 { param($d) $d.canProceed -eq $true -and $d.spotId -eq $spot1 }
$num = [int]$spot1.Substring(1)
Check "QR resolve URL form '...?qr=$spot1'" (Invoke-Api GET "/api/qr/resolve?code=$([uri]::EscapeDataString("https://x.example/?qr=$spot1"))" -Token $tokenA) 200 { param($d) $d.spotId -eq $spot1 }
Check "QR resolve short form 'p$num'" (Invoke-Api GET "/api/qr/resolve?code=p$num" -Token $tokenA) 200 { param($d) $d.spotId -eq $spot1 }
Check "QR resolve garbage -> 400" (Invoke-Api GET "/api/qr/resolve?code=hello" -Token $tokenA) 400
Check "QR resolve P37 -> canProceed false" (Invoke-Api GET "/api/qr/resolve?code=P37" -Token $tokenA) 200 { param($d) $d.canProceed -eq $false -and $d.reason }

Check "B reserves $spot2" (Invoke-Api POST "/api/reservations" @{ spotId = $spot2 } -Token $tokenB) 201 { param($d) $d.status -eq "reserved" }
Check "A reserves the same spot -> 409" (Invoke-Api POST "/api/reservations" @{ spotId = $spot2 } -Token $tokenA) 409
Check "B reserves a second spot -> 409" (Invoke-Api POST "/api/reservations" @{ spotId = $spot1 } -Token $tokenB) 409
Check "map shows $spot2 reserved" (Invoke-Api GET "/api/spots") 200 { param($d) ($d.spots | Where-Object { $_.id -eq $spot2 }).status -eq "reserved" }
Check "public map has no plates" (Invoke-Api GET "/api/spots") 200 { param($d) -not ($d.spots | Where-Object { $_.plate -or $_.reservedBy }) }
Check "host map shows who reserved $spot2" (Invoke-Api GET "/api/spots" -Token $hostToken) 200 { param($d) ($d.spots | Where-Object { $_.id -eq $spot2 }).reservedBy -eq $plateB }
Check "B sees the current reservation" (Invoke-Api GET "/api/reservations/current" -Token $tokenB) 200 { param($d) $d.active -eq $true -and $d.spotId -eq $spot2 }
Check "B cancels reservation" (Invoke-Api DELETE "/api/reservations/current" -Token $tokenB) 200 { param($d) $d.status -eq "available" }
Check "B cancels again -> 404" (Invoke-Api DELETE "/api/reservations/current" -Token $tokenB) 404

# ---------------------------------------------------------------- 4. plate ownership

Section "Plate ownership (customer may only access own plate)"
Check "A reads B's active session -> 403" (Invoke-Api GET "/api/parking/sessions/active?plate=$plateB" -Token $tokenA) 403
Check "A reads B's fines -> 403" (Invoke-Api GET "/api/fines?plate=$plateB" -Token $tokenA) 403
Check "A pays for B's plate -> 403" (Invoke-Api POST "/api/parking/sessions/pay" @{ spotId = $spot1; plate = $plateB; paidMinutes = 60; paidAmount = 50 } -Token $tokenA) 403
Check "host cannot use pay endpoint -> 403" (Invoke-Api POST "/api/parking/sessions/pay" @{ spotId = $spot1; plate = $plateA; paidMinutes = 60 } -Token $hostToken) 403

# ---------------------------------------------------------------- 5. pay + session

Section "Payment and session"
Check "pay with wrong amount -> 400" (Invoke-Api POST "/api/parking/sessions/pay" @{ spotId = $spot1; paidMinutes = 60; paidAmount = 1 } -Token $tokenA) 400
Check "pay with invalid minutes -> 400" (Invoke-Api POST "/api/parking/sessions/pay" @{ spotId = $spot1; paidMinutes = 30 } -Token $tokenA) 400
Check "A pays 60 min / 50 TL at $spot1" (Invoke-Api POST "/api/parking/sessions/pay" @{ spotId = $spot1; paidMinutes = 60; paidAmount = 50; paymentMethod = "card" } -Token $tokenA) 201 { param($d) $d.session.paidMinutes -eq 60 -and $d.spot.status -eq "occupied" }
Check "A pays again at same spot -> extended to 120 min" (Invoke-Api POST "/api/parking/sessions/pay" @{ spotId = $spot1; paidMinutes = 60; paidAmount = 50 } -Token $tokenA) 201 { param($d) $d.session.paidMinutes -eq 120 }
Check "A pays at a different spot -> 409" (Invoke-Api POST "/api/parking/sessions/pay" @{ spotId = $spot2; paidMinutes = 60; paidAmount = 50 } -Token $tokenA) 409
Check "B pays at A's occupied spot -> 409" (Invoke-Api POST "/api/parking/sessions/pay" @{ spotId = $spot1; paidMinutes = 60; paidAmount = 50 } -Token $tokenB) 409
Check "A cannot reserve while parked -> 409" (Invoke-Api POST "/api/reservations" @{ spotId = $spot2 } -Token $tokenA) 409
Check "active session has remaining time" (Invoke-Api GET "/api/parking/sessions/active" -Token $tokenA) 200 { param($d) $d.active -eq $true -and $d.session.remainingMs -gt 0 -and $d.session.estimatedPenalty -eq 0 }

# ---------------------------------------------------------------- 6. exit gate

Section "Exit gate"
Check "exit check without auth -> 401" (Invoke-Api POST "/api/exit/check" @{ plate = $plateA }) 401
Check "exit check as customer -> 403" (Invoke-Api POST "/api/exit/check" @{ plate = $plateA } -Token $tokenA) 403
Check "exit check as host, on time" (Invoke-Api POST "/api/exit/check" @{ plate = $plateA } -Token $hostToken) 200 { param($d) $d.hasPenalty -eq $false -and $d.spotId -eq $spot1 }
# paid 120 min, simulated 200 min -> 80 over -> ceil(80/60) = 2 hours x 60 = 120 TL
Check "exit check simulated 200 min -> 120 TL penalty (needs DEMO_MODE=true)" (Invoke-Api POST "/api/exit/check" @{ plate = $plateA; simulatedMinutes = 200 } -Token $hostToken) 200 { param($d) $d.overMinutes -eq 80 -and $d.penaltyAmount -eq 120 }
Check "exit check for unknown plate -> 404" (Invoke-Api POST "/api/exit/check" @{ plate = "NOPE$rand" } -Token $hostToken) 404
if ($DeviceKey) {
    Check "exit check with X-Device-Key" (Invoke-Api POST "/api/exit/check" @{ plate = $plateA } -Headers @{ "X-Device-Key" = $DeviceKey }) 200 { param($d) $d.plate -eq $plateA }
    Check "exit check with wrong device key -> 401/403" (Invoke-Api POST "/api/exit/check" @{ plate = $plateA } -Headers @{ "X-Device-Key" = "wrong-$DeviceKey" }) 401, 403
} else {
    Write-Host "  SKIP  device key tests (pass -DeviceKey <DEVICE_API_KEY> to run them)" -ForegroundColor Yellow
}

# ---------------------------------------------------------------- 7. end session, history, fines

Section "End session, history, fines"
Check "A ends session -> no fine, spot available" (Invoke-Api POST "/api/parking/sessions/end" @{} -Token $tokenA) 200 { param($d) $null -eq $d.fineCreated -and $d.spotStatus -eq "available" }
Check "end again -> 404" (Invoke-Api POST "/api/parking/sessions/end" @{} -Token $tokenA) 404
Check "no active session now" (Invoke-Api GET "/api/parking/sessions/active" -Token $tokenA) 200 { param($d) $d.active -eq $false }
Check "history has the completed session" (Invoke-Api GET "/api/parking/history" -Token $tokenA) 200 { param($d) @($d.items | Where-Object { $_.spotId -eq $spot1 -and $_.status -eq "Completed" }).Count -ge 1 }
Check "fines: nothing unpaid" (Invoke-Api GET "/api/fines" -Token $tokenA) 200 { param($d) [double]$d.unpaidTotal -eq 0 }
Check "host sees $spot1 available again" (Invoke-Api GET "/api/spots" -Token $hostToken) 200 { param($d) ($d.spots | Where-Object { $_.id -eq $spot1 }).status -eq "available" }

# ---------------------------------------------------------------- 7b. exit camera ends session (exit/leave) + paying the fine

Section "Exit leave (camera ends session) and fine payment"
Check "B pays 60 min at $spot2" (Invoke-Api POST "/api/parking/sessions/pay" @{ spotId = $spot2; paidMinutes = 60; paidAmount = 50 } -Token $tokenB) 201 { param($d) $d.spot.status -eq "occupied" }
Check "exit leave as customer -> 403" (Invoke-Api POST "/api/exit/leave" @{ plate = $plateB } -Token $tokenB) 403
# paid 60, simulated 130 -> 70 over -> ceil(70/60) = 2 hours x 60 = 120 TL
$leaveAuth = if ($DeviceKey) { @{ Headers = @{ "X-Device-Key" = $DeviceKey } } } else { @{ Token = $hostToken } }
Check "exit leave simulated 130 min -> session ended, 120 TL fine, spot free" (Invoke-Api POST "/api/exit/leave" @{ plate = $plateB; simulatedMinutes = 130 } @leaveAuth) 200 { param($d) $d.sessionEnded -eq $true -and $d.penaltyAmount -eq 120 -and $d.fineCreated.amount -eq 120 -and $d.spotStatus -eq "available" -and $d.completedSession.status -eq "Completed" }
Check "exit leave again -> 404" (Invoke-Api POST "/api/exit/leave" @{ plate = $plateB } @leaveAuth) 404
Check "public map shows $spot2 available" (Invoke-Api GET "/api/spots") 200 { param($d) ($d.spots | Where-Object { $_.id -eq $spot2 }).status -eq "available" }
$finesB = Invoke-Api GET "/api/fines" -Token $tokenB
Check "B has 120 TL unpaid" $finesB 200 { param($d) [double]$d.unpaidTotal -eq 120 }
$fineId = @($finesB.Data.fines | Where-Object { -not $_.paid })[0].id
Check "A pays B's fine -> 404" (Invoke-Api POST "/api/fines/$fineId/pay" @{} -Token $tokenA) 404
Check "B pays the fine" (Invoke-Api POST "/api/fines/$fineId/pay" @{} -Token $tokenB) 200 { param($d) $d.fine.paid -eq $true }
Check "pay it again -> 409" (Invoke-Api POST "/api/fines/$fineId/pay" @{} -Token $tokenB) 409
Check "B has nothing unpaid" (Invoke-Api GET "/api/fines" -Token $tokenB) 200 { param($d) [double]$d.unpaidTotal -eq 0 }

# ---------------------------------------------------------------- 7c. pricing + camera log

Section "Pricing and camera entry/exit log"
Check "GET /api/pricing (public) lists 4 prices" (Invoke-Api GET "/api/pricing") 200 { param($d) @($d.prices).Count -eq 4 -and ($d.dynamic -or (@($d.prices | Where-Object { $_.minutes -eq 60 })[0].price -eq 50)) }
if ($DeviceKey) {
    $dev = @{ "X-Device-Key" = $DeviceKey }
    $plateC = "TC$rand"; $plateD = "TD$rand"; $plateE = "TE$rand"
    $created = New-Object System.Collections.ArrayList
    $t0 = [DateTimeOffset]::UtcNow.AddMinutes(-90).ToUnixTimeMilliseconds()

    Check "camera event without auth -> 401" (Invoke-Api POST "/api/camera/events" @{ plate = $plateC; direction = "entry" }) 401
    Check "camera event as customer -> 403" (Invoke-Api POST "/api/camera/events" @{ plate = $plateC; direction = "entry" } -Token $tokenA) 403
    Check "camera event bad direction -> 400" (Invoke-Api POST "/api/camera/events" @{ plate = $plateC; direction = "sideways" } -Headers $dev) 400
    Check "camera event in the future -> 400" (Invoke-Api POST "/api/camera/events" @{ plate = $plateC; direction = "entry"; timestamp = [DateTimeOffset]::UtcNow.AddHours(2).ToString("o") } -Headers $dev) 400

    $r = Invoke-Api POST "/api/camera/events" @{ plate = $plateC; timestamp = $t0; lot = "smoke" } -Headers $dev
    Check "plate only, first read of $plateC -> backend decides ENTRY" $r 201 { param($d) $d.directionInferred -eq $true -and $d.event.direction -eq "entry" -and $d.event.source -eq "camera" -and $null -eq $d.parking }
    if ($r.Data.event) { [void]$created.Add($r.Data.event.id) }
    Check "same read again -> duplicate, not stored" (Invoke-Api POST "/api/camera/events" @{ plate = $plateC; timestamp = $t0 + 30000 } -Headers $dev) 200 { param($d) $d.duplicate -eq $true }
    $r = Invoke-Api POST "/api/camera/events" @{ plate = $plateC; lot = "smoke" } -Headers $dev
    Check "plate only, next read of $plateC -> backend decides EXIT" $r 201 { param($d) $d.event.direction -eq "exit" -and $null -eq $d.parking }
    if ($r.Data.event) { [void]$created.Add($r.Data.event.id) }
    $r = Invoke-Api POST "/api/camera/events" @{ plate = $plateD; direction = "out"; lot = "smoke" } -Headers $dev
    Check "exit with no entry ($plateD, already inside) is logged" $r 201 { param($d) $d.event.direction -eq "exit" }
    if ($r.Data.event) { [void]$created.Add($r.Data.event.id) }
    $r = Invoke-Api POST "/api/camera/events" @{ plate = $plateE; direction = "entry"; timestamp = [DateTimeOffset]::UtcNow.AddMinutes(-5).ToString("o"); note = "added by admin" } -Token $hostToken
    Check "admin adds an entry by hand -> source manual" $r 201 { param($d) $d.event.source -eq "manual" }
    if ($r.Data.event) { [void]$created.Add($r.Data.event.id) }

    Check "A parks at $spot1 (QR, 60 min)" (Invoke-Api POST "/api/parking/sessions/pay" @{ spotId = $spot1; paidMinutes = 60; paidAmount = 50 } -Token $tokenA) 201
    $r = Invoke-Api POST "/api/camera/events" @{ plate = $plateA; lot = "smoke" } -Headers $dev
    Check "plate only for $plateA (parked with QR) -> EXIT, ends the session, frees $spot1" $r 201 { param($d) $d.event.direction -eq "exit" -and $d.parking.sessionEnded -eq $true -and $d.parking.spotStatus -eq "available" -and $d.event.sessionId -eq $d.parking.completedSession.id }
    if ($r.Data.event) { [void]$created.Add($r.Data.event.id) }
    Check "$spot1 is available on the public map" (Invoke-Api GET "/api/spots") 200 { param($d) ($d.spots | Where-Object { $_.id -eq $spot1 }).status -eq "available" }

    Check "log list needs host (device -> 403)" (Invoke-Api GET "/api/camera/events" -Headers $dev) 403
    Check "host lists $plateC's reads" (Invoke-Api GET "/api/camera/events?plate=$plateC" -Token $hostToken) 200 { param($d) $d.count -eq 2 }
    $v = Invoke-Api GET "/api/camera/visits" -Token $hostToken
    Check "visits: $plateC complete (~90 min)" $v 200 { param($d) $x = @($d.items | Where-Object { $_.plate -eq $plateC }); $x.Count -eq 1 -and $x[0].type -eq "complete" -and $x[0].durationMinutes -ge 89 -and $x[0].durationMinutes -le 91 }
    Check "visits: $plateD exit_only, $plateE entry_only" $v 200 { param($d) (@($d.items | Where-Object { $_.plate -eq $plateD })[0].type -eq "exit_only") -and (@($d.items | Where-Object { $_.plate -eq $plateE })[0].type -eq "entry_only") }
    Check "stats has totals and 24 hours" (Invoke-Api GET "/api/camera/stats" -Token $hostToken) 200 { param($d) $d.events -ge 5 -and @($d.byHour).Count -eq 24 }
    Check "events CSV download" (Invoke-Api GET "/api/camera/events?format=csv&plate=$plateC" -Token $hostToken) 200 { param($d) "$d".StartsWith("id,plate,direction") -and "$d".Contains($plateC) }
    Check "visits CSV download" (Invoke-Api GET "/api/camera/visits?format=csv" -Token $hostToken) 200 { param($d) "$d".StartsWith("plate,type,") }

    # clean up: test reads must not end up in the real stats
    $cleanOk = $true
    foreach ($id in $created) { if ((Invoke-Api DELETE "/api/camera/events/$id" -Token $hostToken).Status -ne 200) { $cleanOk = $false } }
    Check "test reads deleted ($($created.Count))" ([pscustomobject]@{ Status = $(if ($cleanOk -and $created.Count -eq 5) { 200 } else { 500 }); Data = $null }) 200
    Check "delete again -> 404" (Invoke-Api DELETE "/api/camera/events/$($created[0])" -Token $hostToken) 404
} else {
    Write-Host "  SKIP  camera log tests (pass -DeviceKey <DEVICE_API_KEY> to run them)" -ForegroundColor Yellow
}

# ---------------------------------------------------------------- 8. support requests

Section "Support requests"
$sup = Invoke-Api POST "/api/support/requests" @{ message = "Smoke test request $rand" } -Token $tokenA
Check "A creates support request" $sup 201 { param($d) $d.id }
Check "A lists own requests" (Invoke-Api GET "/api/support/requests" -Token $tokenA) 200 { param($d) @($d.requests).Count -ge 1 }
Check "B does not see A's requests" (Invoke-Api GET "/api/support/requests" -Token $tokenB) 200 { param($d) @($d.requests | Where-Object { $_.plate -eq $plateA }).Count -eq 0 }
Check "host sees A's request" (Invoke-Api GET "/api/support/requests" -Token $hostToken) 200 { param($d) @($d.requests | Where-Object { $_.id -eq $sup.Data.id }).Count -eq 1 }
Check "host marks it Completed" (Invoke-Api PATCH "/api/host/support/$($sup.Data.id)" @{ status = "Completed" } -Token $hostToken) 200 { param($d) $d.request.status -eq "Completed" }
Check "customer cannot use host endpoint -> 403" (Invoke-Api PATCH "/api/host/support/$($sup.Data.id)" @{ status = "Completed" } -Token $tokenA) 403

# ---------------------------------------------------------------- 9. host actions

Section "Host actions"
Check "host cannot change P37 -> 403" (Invoke-Api PATCH "/api/host/spots/P37/status" @{ status = "available" } -Token $hostToken) 403
Check "occupied without plate -> 400" (Invoke-Api PATCH "/api/host/spots/$spot2/status" @{ status = "occupied" } -Token $hostToken) 400
Check "invalid status -> 400" (Invoke-Api PATCH "/api/host/spots/$spot2/status" @{ status = "broken" } -Token $hostToken) 400

$hv = "HV$rand"
Check "host adds vehicle $hv" (Invoke-Api POST "/api/host/vehicles" @{ plate = $hv } -Token $hostToken) 201
Check "host lists vehicles" (Invoke-Api GET "/api/host/vehicles" -Token $hostToken) 200 { param($d) @($d.vehicles | Where-Object { $_.plate -eq $hv }).Count -eq 1 }
Check "host parks $hv at $spot2 (unmetered)" (Invoke-Api PATCH "/api/host/spots/$spot2/status" @{ status = "occupied"; plate = $hv } -Token $hostToken) 200
Check "delete parked vehicle -> 409" (Invoke-Api DELETE "/api/host/vehicles/$hv" -Token $hostToken) 409
Check "host frees $spot2" (Invoke-Api PATCH "/api/host/spots/$spot2/status" @{ status = "available" } -Token $hostToken) 200
Check "host deletes vehicle $hv" (Invoke-Api DELETE "/api/host/vehicles/$hv" -Token $hostToken) 200 { param($d) $d.removed -eq $true }

# ---------------------------------------------------------------- 10. host vehicle entry modes

Section "Host pre-arrival and camera entry"
$pa = "PA$rand"
$entryMs = [DateTimeOffset]::UtcNow.AddMinutes(-30).ToUnixTimeMilliseconds()
Check "pre-arrival without entryTimestamp -> 400" (Invoke-Api POST "/api/host/spots/$spot2/pre-arrival" @{ plate = $pa } -Token $hostToken) 400
Check "pre-arrival as customer -> 403" (Invoke-Api POST "/api/host/spots/$spot2/pre-arrival" @{ plate = $pa; entryTimestamp = $entryMs } -Token $tokenA) 403
$r = Invoke-Api POST "/api/host/spots/$spot2/pre-arrival" @{ plate = $pa; entryTimestamp = $entryMs } -Token $hostToken
Check "pre-arrival parks $pa and logs a manual entry" $r 200 { param($d) $d.spot.status -eq "occupied" -and $d.session.plate -eq $pa -and $d.entryEvent.source -eq "manual" }
if ($r.Data.entryEvent) { Check "pre-arrival test entry deleted" (Invoke-Api DELETE "/api/camera/events/$($r.Data.entryEvent.id)" -Token $hostToken) 200 }
Check "host frees $spot2" (Invoke-Api PATCH "/api/host/spots/$spot2/status" @{ status = "available" } -Token $hostToken) 200
Check "camera entry with no camera read -> 409" (Invoke-Api POST "/api/host/spots/$spot2/camera-entry" @{ plate = "CE$rand" } -Token $hostToken) 409
if ($DeviceKey) {
    $e = Invoke-Api POST "/api/camera/events" @{ plate = "CE$rand"; direction = "entry"; lot = "smoke" } -Headers @{ "X-Device-Key" = $DeviceKey }
    Check "camera reads CE$rand" $e 201
    Check "host assigns the camera entry to $spot2" (Invoke-Api POST "/api/host/spots/$spot2/camera-entry" @{ plate = "CE$rand" } -Token $hostToken) 200 { param($d) $d.spot.status -eq "occupied" }
    Check "host frees $spot2 again" (Invoke-Api PATCH "/api/host/spots/$spot2/status" @{ status = "available" } -Token $hostToken) 200
    if ($e.Data.event) { Check "camera test entry deleted" (Invoke-Api DELETE "/api/camera/events/$($e.Data.event.id)" -Token $hostToken) 200 }
}

# ---------------------------------------------------------------- summary

Write-Host ""
if ($script:failed -eq 0) {
    Write-Host "ALL $($script:passed) CHECKS PASSED" -ForegroundColor Green
    exit 0
} else {
    Write-Host "$($script:failed) FAILED, $($script:passed) passed" -ForegroundColor Red
    exit 1
}
