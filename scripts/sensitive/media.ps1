param([string]$Kind, [int]$Offset = 0, [switch]$Render)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
Add-Type -AssemblyName System.Drawing
$null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType=WindowsRuntime]
$null = [Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType=WindowsRuntime]
$null = [Windows.Data.Pdf.PdfPageRenderOptions, Windows.Data.Pdf, ContentType=WindowsRuntime]
$methods = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1
}
$asResult = $methods | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' }
$asAction = $methods | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' }
function Wait-Result($operation, [type]$type) {
    $task = $asResult.MakeGenericMethod($type).Invoke($null, @($operation))
    $task.GetAwaiter().GetResult()
}
function Read-Page($stream, $number) {
    $stream.Seek(0)
    $decoder = Wait-Result ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    if ($decoder.PixelWidth * [long]$decoder.PixelHeight -gt 40000000) { throw 'Image too large' }
    $bitmap = Wait-Result ($decoder.GetSoftwareBitmapAsync(
        [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8,
        [Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied)) ([Windows.Graphics.Imaging.SoftwareBitmap])
    try {
        $page = @{number=$number; ocr=''}
        if ($engine -and $bitmap.PixelWidth -le $maxDimension -and $bitmap.PixelHeight -le $maxDimension) {
            $page.ocr = (Wait-Result ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])).Text
        } else { $result.incomplete = $true }
        if ($Render) {
            $stream.Seek(0)
            $read = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($stream.CloneStream())
            $picture = [System.Drawing.Image]::FromStream($read)
            try {
                $scale = [Math]::Min(1.0, 1600.0 / [Math]::Max($picture.Width, $picture.Height))
                $preview = [System.Drawing.Bitmap]::new($picture, [Math]::Max(1, [int]($picture.Width * $scale)),
                    [Math]::Max(1, [int]($picture.Height * $scale)))
                $encoded = [System.IO.MemoryStream]::new()
                try {
                    $preview.Save($encoded, [System.Drawing.Imaging.ImageFormat]::Png)
                    $page.image = [Convert]::ToBase64String($encoded.ToArray())
                } finally { $encoded.Dispose(); $preview.Dispose() }
            } finally { $picture.Dispose(); $read.Dispose() }
        }
        $page
    } finally { $bitmap.Dispose() }
}
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
$maxDimension = [Windows.Media.Ocr.OcrEngine]::MaxImageDimension
$result = @{pages=@(); metadata=@(); incomplete=$false}
$inputStream = [Windows.Storage.Streams.InMemoryRandomAccessStream]::new()
$writer = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForWrite($inputStream)
[Console]::OpenStandardInput().CopyTo($writer)
$writer.Flush()
$inputStream.Seek(0)
if ($Kind -eq 'pdf') {
    $pdf = Wait-Result ([Windows.Data.Pdf.PdfDocument]::LoadFromStreamAsync($inputStream)) ([Windows.Data.Pdf.PdfDocument])
    $end = [Math]::Min([int]$pdf.PageCount, $Offset + 4)
    for ($i=$Offset; $i -lt $end; $i++) {
        $page = $pdf.GetPage($i)
        $rendered = [Windows.Storage.Streams.InMemoryRandomAccessStream]::new()
        try {
            $options = [Windows.Data.Pdf.PdfPageRenderOptions]::new()
            $scale = 1800.0 / [Math]::Max($page.Size.Width, $page.Size.Height)
            $options.DestinationWidth = [Math]::Max(1, [int]($page.Size.Width * $scale))
            $options.DestinationHeight = [Math]::Max(1, [int]($page.Size.Height * $scale))
            $null = $asAction.Invoke($null, @($page.RenderToStreamAsync($rendered, $options))).GetAwaiter().GetResult()
            $result.pages += Read-Page $rendered ($i+1)
        } finally { $page.Dispose(); $rendered.Dispose() }
    }
    if ($end -lt $pdf.PageCount) { $result.nextOffset = $end }
} else {
    $result.pages += Read-Page $inputStream 1
    $inputStream.Seek(0)
    $read = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($inputStream.CloneStream())
    try {
        $image = [System.Drawing.Image]::FromStream($read)
        try {
            foreach ($item in $image.PropertyItems) {
                if ($item.Id -in 1,2,3,4) { $result.gps = $true }
                if ($item.Id -in 315,40093,33432) { $result.author = $true }
                if ($item.Type -eq 2) {
                    $result.metadata += [Text.Encoding]::UTF8.GetString($item.Value).Trim([char]0)
                }
            }
            if ($image.GetFrameCount([System.Drawing.Imaging.FrameDimension]::new($image.FrameDimensionsList[0])) -gt 1) {
                $result.incomplete = $true
            }
        } finally { $image.Dispose() }
    } catch { $result.incomplete = $true }
    finally { $read.Dispose() }
}
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::Write(($result | ConvertTo-Json -Compress -Depth 5))
