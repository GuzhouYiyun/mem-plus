# Render the layered memory sheets at build time. Windows PowerShell/.NET only.
param([string]$Destination = (Join-Path $PSScriptRoot 'dist\art'))
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
New-Item -Type Directory -Force -Path $Destination | Out-Null
function Brush([string]$hex) { [Drawing.SolidBrush]::new([Drawing.ColorTranslator]::FromHtml("#$hex")) }
function Sheet([float]$x, [float]$y, [float]$w, [float]$h, [float]$r, [string]$color) {
  $shape = [Drawing.Drawing2D.GraphicsPath]::new()
  $d = $r * 2
  $shape.AddArc($x,$y,$d,$d,180,90)
  $shape.AddArc(($x+$w-$d),$y,$d,$d,270,90)
  $shape.AddArc(($x+$w-$d),($y+$h-$d),$d,$d,0,90)
  $shape.AddArc($x,($y+$h-$d),$d,$d,90,90)
  $shape.CloseFigure()
  $fill = Brush $color
  $g.FillPath($fill,$shape)
  $fill.Dispose()
  $shape.Dispose()
}
function Mark($x,$y,$scale,$minus) {
  $state = $g.Save()
  $g.TranslateTransform($x,$y)
  $g.ScaleTransform($scale,$scale)
  Sheet 0 0 76 76 14 '1D4967'
  Sheet 10 10 76 76 14 '28B59A'
  Sheet 20 20 76 76 14 'DAFFF3'
  Sheet 36 53 44 10 5 '102C45'
  if (!$minus) { Sheet 53 36 10 44 5 '102C45' }
  $g.Restore($state)
}
foreach ($kind in 'setup','remove') {
  $minus = $kind -eq 'remove'
  foreach ($type in 'banner','panel','icon') {
    $w,$h = switch ($type) { banner {150;57} panel {164;314} icon {128;128} }
    $bitmap = [Drawing.Bitmap]::new(($w*3),($h*3))
    $g = [Drawing.Graphics]::FromImage($bitmap)
    $g.SmoothingMode = 'AntiAlias'
    $g.ScaleTransform(3,3)
    if ($type -eq 'icon') {
      Sheet 1 1 126 126 25 '102C45'
      Mark 16 16 1 $minus
      $small = [Drawing.Bitmap]::new($bitmap,128,128)
      $icon = [Drawing.Icon]::FromHandle($small.GetHicon())
      $out = [IO.File]::Create((Join-Path $Destination "$kind.ico"))
      try { $icon.Save($out) } finally { $out.Dispose(); $icon.Dispose(); $small.Dispose() }
    } else {
      $g.Clear([Drawing.ColorTranslator]::FromHtml('#102C45'))
      if ($type -eq 'banner') {
        Mark 100 9 0.40 $minus
      } else {
        $line = [Drawing.Pen]::new([Drawing.ColorTranslator]::FromHtml('#21506A'),1)
        for ($i=0;$i -lt 14;$i++) {
          $g.DrawBezier($line,-30,(107+$i*7),70,(130+$i*9),76,(285+$i*4),195,(203+$i*8))
        }
        $line.Dispose()
        Mark 33 80 1 $minus
        $font = [Drawing.Font]::new('Segoe UI',18,[Drawing.FontStyle]::Bold,[Drawing.GraphicsUnit]::Pixel)
        $ink = Brush 'DAFFF3'
        $g.DrawString('mem-plus',$font,$ink,33,185)
        $font.Dispose(); $ink.Dispose()
      }
      $flat = [Drawing.Bitmap]::new(($w*2),($h*2),[Drawing.Imaging.PixelFormat]::Format24bppRgb)
      $draw = [Drawing.Graphics]::FromImage($flat)
      $draw.InterpolationMode = 'HighQualityBicubic'
      $draw.DrawImage($bitmap,0,0,$flat.Width,$flat.Height)
      $flat.Save((Join-Path $Destination "$kind-$type.bmp"),[Drawing.Imaging.ImageFormat]::Bmp)
      $draw.Dispose(); $flat.Dispose()
    }
    $g.Dispose(); $bitmap.Dispose()
  }
}
