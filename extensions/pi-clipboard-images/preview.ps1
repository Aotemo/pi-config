$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase

$path = $env:PI_CLIPBOARD_IMAGE_FILE
[xml]$layout = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        WindowStartupLocation="CenterScreen" Background="#17171A" Foreground="#EEEEF2"
        FontFamily="Segoe UI, Microsoft YaHei UI" FontSize="14" UseLayoutRounding="True">
    <DockPanel>
        <Grid DockPanel.Dock="Top" Background="#25252B" Height="48">
            <TextBlock x:Name="ImageInfo" Margin="16,0,98,0" VerticalAlignment="Center" />
            <Button x:Name="EditImage" HorizontalAlignment="Right" VerticalAlignment="Center"
                    Margin="0,0,12,0" Padding="14,4" Content="编辑" />
        </Grid>
        <Image x:Name="PreviewImage" Margin="12" Stretch="Uniform" StretchDirection="DownOnly"
               RenderOptions.BitmapScalingMode="HighQuality" />
    </DockPanel>
</Window>
'@
$reader = [System.Xml.XmlNodeReader]::new($layout)
try { $window = [System.Windows.Markup.XamlReader]::Load($reader) } finally { $reader.Close() }
$window.Title = "Pi · $env:PI_CLIPBOARD_IMAGE_LABEL"
$image = $window.FindName('PreviewImage')
$info = $window.FindName('ImageInfo')
$lastVersion = $null

function Update-Preview {
    $file = [System.IO.FileInfo]::new($path)
    $version = "$($file.LastWriteTimeUtc.Ticks):$($file.Length)"
    if ($version -eq $script:lastVersion) { return }
    # Decode from a temporary stream so Paint can overwrite the image while this window is open.
    $share = [System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete
    $stream = [System.IO.File]::Open($path, 'Open', 'Read', $share)
    try {
        $bitmap = [System.Windows.Media.Imaging.BitmapImage]::new()
        $bitmap.BeginInit()
        $bitmap.CacheOption = 'OnLoad'
        $bitmap.StreamSource = $stream
        $bitmap.EndInit()
        $bitmap.Freeze()
    } finally {
        $stream.Dispose()
    }
    $image.Source = $bitmap
    $info.Text = "$env:PI_CLIPBOARD_IMAGE_LABEL  ·  $($bitmap.PixelWidth) × $($bitmap.PixelHeight)"
    $script:lastVersion = $version
}

Update-Preview
$workArea = [System.Windows.SystemParameters]::WorkArea
$window.Width = [Math]::Min($workArea.Width * 0.9, [Math]::Max(380, $image.Source.Width + 40))
$window.Height = [Math]::Min($workArea.Height * 0.9, [Math]::Max(240, $image.Source.Height + 110))

$window.FindName('EditImage').Add_Click({
    try {
        [void][System.Diagnostics.Process]::Start($env:PI_CLIPBOARD_IMAGE_EDITOR, ('"{0}"' -f $path))
    } catch {
        [void][System.Windows.MessageBox]::Show($window, "无法打开画图：$($_.Exception.Message)", 'Pi', 'OK', 'Error')
    }
})
$window.Add_Activated({
    # If Paint is still saving, keep the last preview and retry on the next activation.
    try { Update-Preview } catch {}
})
[void]$window.ShowDialog()
