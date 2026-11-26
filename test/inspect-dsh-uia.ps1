# Read-only: never invokes patterns, focuses windows, sends input, or prints arbitrary UI text.
[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][int] $ProcessId,
  [long] $WindowHandle = 0,
  [ValidateSet('Root','ChromeExtensions','ChromePanel','Desktop')][string] $Scope = 'Root',
  [string] $ExpectedUrl,
  [ValidateRange(32,2000)][int] $MaxNodes = 600,
  [ValidateRange(4,25)][int] $MaxDepth = 16,
  [ValidateRange(250,10000)][int] $BudgetMs = 3000,
  [string[]] $ControlName = @()
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes

$process = Get-Process -Id $ProcessId
if ($process.ProcessName -notin @('chrome','DeepSeek Harness')) { throw 'Select an exact Chrome or DeepSeek Harness process.' }
if ($process.SessionId -ne (Get-Process -Id $PID).SessionId) { throw 'Window is in a different Windows session.' }
if ($Scope -like 'Chrome*' -and $process.ProcessName -ne 'chrome') { throw 'Chrome scope requires the Chrome main process.' }
if ($Scope -eq 'Desktop' -and $process.ProcessName -ne 'DeepSeek Harness') { throw 'Desktop scope requires the DSH main process.' }
$handle = if ($WindowHandle -eq 0) { $process.MainWindowHandle } else { [IntPtr]$WindowHandle }
if ($handle -eq [IntPtr]::Zero) { throw 'The process has no main window; specify the exact owned -WindowHandle.' }
$root = [System.Windows.Automation.AutomationElement]::FromHandle($handle)
if ($null -eq $root -or $root.Current.ProcessId -ne $ProcessId -or
    $root.Current.ControlType -ne [System.Windows.Automation.ControlType]::Window -or $root.Current.ClassName -ne 'Chrome_WidgetWin_1') {
  throw 'Handle did not resolve to a Chromium window owned by the specified process.'
}
'pid={0}; hwnd={1}; session={2}; class={3}; type={4}' -f $ProcessId,$handle,$process.SessionId,$root.Current.ClassName,$root.Current.ControlType.ProgrammaticName
if ($Scope -eq 'Root') { return }

if ($Scope -eq 'ChromeExtensions' -and -not $ExpectedUrl) { $ExpectedUrl = 'chrome://extensions/' }
if ($Scope -like 'Chrome*') {
  if ($ExpectedUrl -notmatch '^chrome://extensions(?:/\?id=[a-p]{32}|/?)$') {
    if ($Scope -ne 'ChromePanel' -or $ExpectedUrl -notmatch '^http://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/[^\s]*$') {
      throw 'Use chrome://extensions/ or supply the exact owned HTTP loopback test URL for ChromePanel.'
    }
  }
}

$watch = [System.Diagnostics.Stopwatch]::StartNew()
$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
$queue = New-Object 'System.Collections.Generic.Queue[object]'
$queue.Enqueue([pscustomobject]@{ Element=$root; Depth=0 })
$visited = 0
$reads = 0
$hits = 0
$chromeVerified = ($Scope -eq 'Desktop')
$omniChecked = $false
$skippedDocs = 0
$depthLimited = $false
$extensionControls = '^(DSH|Extensions|Reload(?: extension)?|Developer mode|Details|Manage Extensions|Search extensions|Extension reloaded)$'
$panelControls = '^(DSH|DSH Browser Control|Open DSH side panel|Open side panel|Close side panel|Extensions|Pair(?:ing settings)?|Save and connect|Send|Connected|Not paired|Waking the extension.?|Target tab|Choose a tab|Activate target|DSH conversation|No live conversation|Model|No model available|Attach a fresh viewport screenshot|Chrome target and DSH conversation|Pick a target|Select(?: a)? (?:target )?tab|Use this tab|Use current tab|Change target|Refresh|Message DSH|Canvas Fixture [AB])$'
$dshControls = '^(Settings|Plugins(?: list)?|Installed(?: plugins)?|DSH Browser Control|Browser Control|@local/browser-control|Manage Plugins|Enable(?: plugin)?|Disable(?: plugin)?|Reload(?: plugin)?|Refresh|Add plugin|Open folder|Retry)$'
$allow = switch ($Scope) { ChromeExtensions { $extensionControls }; ChromePanel { $panelControls }; Desktop { $dshControls } }
$deferred = New-Object 'System.Collections.Generic.List[object]'

function Read-Property($element, $key) { $element.GetCurrentPropertyValue($key, $true) }
function Format-Control($element,$entry,$txt,$kind) {
  $actions = @($element.GetSupportedPatterns() | ForEach-Object { $_.ProgrammaticName -replace 'PatternIdentifiers\.Pattern$','' }) -join ','
  $offscreen = $element.Current.IsOffscreen
  $box = $element.Current.BoundingRectangle
  $bounds = if ($offscreen -or $box.IsEmpty) { 'n/a' } else { '{0},{1},{2},{3}' -f $box.X,$box.Y,$box.Width,$box.Height }
  return 'name="{0}"; type={1}; depth={2}; automationId="{3}"; enabled={4}; offscreen={5}; patterns={6}; bounds={7}' -f $txt,$kind,$entry.Depth,$element.Current.AutomationId,$element.Current.IsEnabled,$offscreen,$actions,$bounds
}

while ($queue.Count -gt 0 -and $visited -lt $MaxNodes -and $watch.ElapsedMilliseconds -lt $BudgetMs) {
  $entry = $queue.Dequeue()
  $element = $entry.Element
  $visited++
  try {
    $type = $element.Current.ControlType
    $class = $element.Current.ClassName
    if ($null -eq $type) { continue }
    if ($type -eq [System.Windows.Automation.ControlType]::Tab -or $type -eq [System.Windows.Automation.ControlType]::TabItem) { continue }
    if ($Scope -like 'Chrome*' -and -not $chromeVerified -and ($type -eq [System.Windows.Automation.ControlType]::Document -or $class -eq 'Chrome_RenderWidgetHostHWND')) { $deferred.Add($entry); continue }
    $name = if ($entry.Depth -eq 0) { '' } else { $element.Current.Name }
    $kind = $type.ProgrammaticName -replace '^ControlType\.',''
    if ($Scope -like 'Chrome*' -and -not $omniChecked -and $type -eq [System.Windows.Automation.ControlType]::Edit -and
        ($element.Current.AutomationId -eq 'addressEditBox' -or $name -match '^(Address and search bar|Address bar|Omnibox)$')) {
      $omniChecked = $true
      $value = $null
      if (-not $element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern,[ref]$value)) { throw 'Omnibox value is not accessible; no Chrome page controls were traversed.' }
      $actual = $value.Current.Value
      $validated = $actual -ceq $ExpectedUrl -or $actual.TrimEnd('/') -ceq $ExpectedUrl.TrimEnd('/')
      # Chrome sometimes elides the http:// scheme in its inactive omnibox UI.
      if (-not $validated -and $ExpectedUrl.StartsWith('http://')) { $validated = $actual -ceq $ExpectedUrl.Substring(7) }
      if (-not $validated) { throw 'Focused Chrome document is not the explicitly selected test URL; no Chrome page controls were traversed.' }
      $chromeVerified = $true
      foreach ($item in $deferred) { $queue.Enqueue($item) }
      $deferred.Clear()
      'Expected Chrome omnibox URL matched.'
    }
    if ($chromeVerified -and ($name -match $allow -or $ControlName -contains $name)) {
      if ($name -eq '') { continue }
      Format-Control $element $entry $name $kind
      $hits++
    }
    if ($entry.Depth -ge $MaxDepth) { $depthLimited = $true; continue }
    if ($Scope -eq 'ChromePanel' -and $chromeVerified -and $type -eq [System.Windows.Automation.ControlType]::Document -and $name -notmatch '^(DSH|DSH Browser Control|Extensions)$') { $skippedDocs++; continue }
    $child = $walker.GetFirstChild($element)
    while ($null -ne $child -and ($visited + $queue.Count + $deferred.Count) -lt $MaxNodes -and $reads -lt ($MaxNodes * 2) -and $watch.ElapsedMilliseconds -lt $BudgetMs) {
      $reads++
      $queue.Enqueue([pscustomobject]@{ Element=$child; Depth=$entry.Depth+1 })
      $child = $walker.GetNextSibling($child)
    }
  } catch [System.Windows.Automation.ElementNotAvailableException] {
    continue # Lens changed while being read; no retry or UI changes.
  }
}
if (-not $chromeVerified) { throw 'Matching Chrome omnibox not found within bounds; the Chromium provider may expose a different localized label.' }
'visited={0}; hits={1}; skippedDocs={2}; depthLimitReached={3}; bounded={4}; elapsedMs={5}' -f $visited,$hits,$skippedDocs,$depthLimited,($queue.Count -gt 0 -or $visited -ge $MaxNodes -or $watch.ElapsedMilliseconds -ge $BudgetMs),$watch.ElapsedMilliseconds
