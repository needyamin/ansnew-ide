/**
 * Build Windows installer & IDE icon/visual assets from `public/company_logo.png`.
 * Generates:
 *   - installer/assets/spid3r-ide.ico (multi-size PNG-compressed ICO: 16..256 px)
 *   - installer/assets/nsis-header.bmp (150x57, 24-bit BMP for MUI2 header)
 *   - installer/assets/nsis-welcome.bmp (164x314, 24-bit BMP for MUI2 welcome/finish)
 *   - installer/assets/msix/*.png (Store, Square44/150/310, targetsize, Wide310x150, SplashScreen)
 *   - installer/assets/tray.ico (tight-cropped company logo, DIB ICO: 16..64 px, for the system tray)
 *   - public/favicon.ico + public/favicon-32x32.png (tight-cropped company logo for browser tab)
 *
 * If `public/company_logo.png` is missing, generates a fallback 512x512 RGBA PNG first.
 *
 * Usage: node scripts/build-icons.mjs
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SOURCE_LOGO = path.join(ROOT, 'public', 'company_logo.png');
const ASSETS_DIR = path.join(ROOT, 'installer', 'assets');
const MSIX_ASSETS_DIR = path.join(ASSETS_DIR, 'msix');

const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
const TRAY_ICO_SIZES = [16, 20, 24, 32, 40, 48, 64];
const FAVICON_SIZES = [16, 24, 32, 48, 64, 128, 256];
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function runPs(scriptPath) {
  const res = spawnSync(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
    { encoding: 'utf8' }
  );
  if (res.status !== 0) {
    throw new Error(`PowerShell icon script failed (exit ${res.status}):\n${res.stdout}\n${res.stderr}`);
  }
  return res.stdout;
}

/**
 * Pack PNG images at each size into a single Vista+ PNG-encoded multi-resolution `.ico`.
 */
function buildIcoFromPngs(entries, outIcoPath) {
  const count = entries.length;
  const headerSize = 6;
  const dirEntrySize = 16;
  let offset = headerSize + count * dirEntrySize;

  const header = Buffer.alloc(headerSize);
  header.writeUInt16LE(0, 0); // Reserved
  header.writeUInt16LE(1, 2); // Type: 1 = ICON
  header.writeUInt16LE(count, 4);

  const dirBuffers = [];
  const dataBuffers = [];

  for (const { size, data } of entries) {
    if (!data.subarray(0, 8).equals(PNG_MAGIC)) {
      throw new Error(`Frame ${size}x${size} is not a valid PNG`);
    }
    const entry = Buffer.alloc(dirEntrySize);
    entry.writeUInt8(size >= 256 ? 0 : size, 0); // Width (0 encodes 256)
    entry.writeUInt8(size >= 256 ? 0 : size, 1); // Height (0 encodes 256)
    entry.writeUInt8(0, 2); // Color count
    entry.writeUInt8(0, 3); // Reserved
    entry.writeUInt16LE(1, 4); // Planes
    entry.writeUInt16LE(32, 6); // Bits per pixel
    entry.writeUInt32LE(data.length, 8);
    entry.writeUInt32LE(offset, 12);

    dirBuffers.push(entry);
    dataBuffers.push(data);
    offset += data.length;
  }

  const outBuf = Buffer.concat([header, ...dirBuffers, ...dataBuffers]);
  fs.writeFileSync(outIcoPath, outBuf);
}

function validateIco(icoPath, expectedCount) {
  const buf = fs.readFileSync(icoPath);
  if (buf.length < 6) throw new Error('ICO too small');
  const reserved = buf.readUInt16LE(0);
  const type = buf.readUInt16LE(2);
  const count = buf.readUInt16LE(4);
  if (reserved !== 0 || type !== 1 || count !== expectedCount) {
    throw new Error(`Invalid ICO header: reserved=${reserved}, type=${type}, count=${count}`);
  }
  for (let i = 0; i < count; i += 1) {
    const entryOffset = 6 + i * 16;
    const size = buf.readUInt32LE(entryOffset + 8);
    const dataOffset = buf.readUInt32LE(entryOffset + 12);
    const frame = buf.subarray(dataOffset, dataOffset + size);
    if (!frame.subarray(0, 8).equals(PNG_MAGIC)) {
      throw new Error(`ICO frame ${i} does not start with PNG magic bytes`);
    }
  }
}

/**
 * Decode an 8-bit RGB/RGBA PNG (as written by System.Drawing) into top-down RGBA.
 */
function decodePngToRgba(pngBuf) {
  if (!pngBuf.subarray(0, 8).equals(PNG_MAGIC)) throw new Error('Not a PNG buffer');
  let off = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idat = [];
  while (off < pngBuf.length) {
    const len = pngBuf.readUInt32BE(off);
    const type = pngBuf.toString('ascii', off + 4, off + 8);
    const data = pngBuf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (data[8] !== 8) throw new Error(`Unsupported PNG bit depth: ${data[8]}`);
      colorType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  if (!channels) throw new Error(`Unsupported PNG color type: ${colorType}`);

  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const pixels = Buffer.alloc(height * stride);
  let pos = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[pos++];
    for (let x = 0; x < stride; x += 1) {
      const cur = raw[pos++];
      const a = x >= channels ? pixels[y * stride + x - channels] : 0;
      const b = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const c = x >= channels && y > 0 ? pixels[(y - 1) * stride + x - channels] : 0;
      let v;
      if (filter === 0) v = cur;
      else if (filter === 1) v = cur + a;
      else if (filter === 2) v = cur + b;
      else if (filter === 3) v = cur + ((a + b) >> 1);
      else {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v = cur + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      }
      pixels[y * stride + x] = v & 255;
    }
  }

  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    rgba[i * 4] = pixels[i * channels];
    rgba[i * 4 + 1] = pixels[i * channels + 1];
    rgba[i * 4 + 2] = pixels[i * channels + 2];
    rgba[i * 4 + 3] = channels === 4 ? pixels[i * channels + 3] : 255;
  }
  return { width, height, rgba };
}

/**
 * Encode a frame as an uncompressed 32-bit DIB. The .NET Framework `Icon`
 * class used by the C# launcher loads DIB frames reliably (PNG-compressed
 * frames can fail), so the tray ICO uses this format.
 */
function buildDibFrame(size, rgba) {
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0); // biSize
  header.writeInt32LE(size, 4); // biWidth
  header.writeInt32LE(size * 2, 8); // biHeight (XOR + AND)
  header.writeUInt16LE(1, 12); // biPlanes
  header.writeUInt16LE(32, 14); // biBitCount
  header.writeUInt32LE(0, 16); // BI_RGB
  header.writeUInt32LE(size * size * 4, 20); // biSizeImage

  const xor = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    const srcRow = y * size * 4;
    const dstRow = (size - 1 - y) * size * 4; // bottom-up
    for (let x = 0; x < size; x += 1) {
      const s = srcRow + x * 4;
      const d = dstRow + x * 4;
      xor[d] = rgba[s + 2]; // B
      xor[d + 1] = rgba[s + 1]; // G
      xor[d + 2] = rgba[s]; // R
      xor[d + 3] = rgba[s + 3]; // A
    }
  }

  const maskStride = Math.ceil(size / 32) * 4;
  const and = Buffer.alloc(maskStride * size);
  for (let y = 0; y < size; y += 1) {
    const srcRow = y * size * 4;
    const dstRow = (size - 1 - y) * maskStride; // bottom-up
    for (let x = 0; x < size; x += 1) {
      if (rgba[srcRow + x * 4 + 3] < 128) {
        and[dstRow + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
  }

  return Buffer.concat([header, xor, and]);
}

function buildIcoFromPngFiles(pngFrames, outIcoPath) {
  const frames = pngFrames.map(({ size, data }) => {
    const { width, height, rgba } = decodePngToRgba(data);
    if (width !== size || height !== size) {
      throw new Error(`Frame for ${size}px decoded as ${width}x${height}`);
    }
    return { size, data: buildDibFrame(size, rgba) };
  });

  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(frames.length, 4);

  const entries = [];
  const blobs = [];
  let offset = 6 + frames.length * 16;
  for (const { size, data } of frames) {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(size >= 256 ? 0 : size, 0);
    entry.writeUInt8(size >= 256 ? 0 : size, 1);
    entry.writeUInt8(0, 2);
    entry.writeUInt8(0, 3);
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(data.length, 8);
    entry.writeUInt32LE(offset, 12);
    entries.push(entry);
    blobs.push(data);
    offset += data.length;
  }
  fs.writeFileSync(outIcoPath, Buffer.concat([header, ...entries, ...blobs]));
  validateDibIco(outIcoPath, frames.length);
}

function validateDibIco(icoPath, expectedCount) {
  const buf = fs.readFileSync(icoPath);
  if (buf.length < 6) throw new Error(`ICO too small: ${icoPath}`);
  const reserved = buf.readUInt16LE(0);
  const type = buf.readUInt16LE(2);
  const count = buf.readUInt16LE(4);
  if (reserved !== 0 || type !== 1 || count !== expectedCount) {
    throw new Error(`Invalid ICO header in ${icoPath}: reserved=${reserved}, type=${type}, count=${count}`);
  }
  for (let i = 0; i < count; i += 1) {
    const entryOffset = 6 + i * 16;
    const size = buf.readUInt32LE(entryOffset + 8);
    const dataOffset = buf.readUInt32LE(entryOffset + 12);
    if (dataOffset + size > buf.length) throw new Error(`ICO frame ${i} in ${icoPath} is truncated`);
    const biSize = buf.readUInt32LE(dataOffset);
    const biWidth = buf.readInt32LE(dataOffset + 4);
    const biHeight = buf.readInt32LE(dataOffset + 8);
    if (biSize !== 40 || biWidth !== (buf[entryOffset] || 256) || biHeight !== biWidth * 2) {
      throw new Error(`ICO frame ${i} in ${icoPath} has an invalid DIB header`);
    }
  }
}

function main() {
  if (process.platform !== 'win32') {
    throw new Error('scripts/build-icons.mjs uses Windows System.Drawing and must run on win32');
  }

  ensureDir(ASSETS_DIR);
  ensureDir(MSIX_ASSETS_DIR);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spid3r-icons-'));
  const icoTmpDir = path.join(tmpDir, 'ico');
  ensureDir(icoTmpDir);

  const psEscape = (p) => p.replace(/'/g, "''");
  const psScriptPath = path.join(tmpDir, 'generate-assets.ps1');

  const psSource = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$sourceLogo = '${psEscape(SOURCE_LOGO)}'
$assetsDir = '${psEscape(ASSETS_DIR)}'
$msixDir = '${psEscape(MSIX_ASSETS_DIR)}'
$icoTmpDir = '${psEscape(icoTmpDir)}'

function New-HighQualityGraphics([System.Drawing.Image]$img) {
  $g = [System.Drawing.Graphics]::FromImage($img)
  $g.CompositingMode = [System.Drawing.Drawing2D.CompositingMode]::SourceOver
  $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  return $g
}

function Get-OpaqueBounds([System.Drawing.Bitmap]$bmp) {
  $minX = $bmp.Width
  $minY = $bmp.Height
  $maxX = -1
  $maxY = -1
  $rect = [System.Drawing.Rectangle]::new(0, 0, $bmp.Width, $bmp.Height)
  $data = $bmp.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  try {
    $stride = [Math]::Abs($data.Stride)
    $bytes = New-Object byte[] ($stride * $bmp.Height)
    [System.Runtime.InteropServices.Marshal]::Copy($data.Scan0, $bytes, 0, $bytes.Length)
    for ($y = 0; $y -lt $bmp.Height; $y++) {
      $rowOffset = $y * $stride
      for ($x = 0; $x -lt $bmp.Width; $x++) {
        $alpha = $bytes[$rowOffset + $x * 4 + 3]
        if ($alpha -gt 8) {
          if ($x -lt $minX) { $minX = $x }
          if ($x -gt $maxX) { $maxX = $x }
          if ($y -lt $minY) { $minY = $y }
          if ($y -gt $maxY) { $maxY = $y }
        }
      }
    }
  } finally {
    $bmp.UnlockBits($data)
  }
  if ($maxX -lt $minX -or $maxY -lt $minY) {
    return [System.Drawing.Rectangle]::new(0, 0, $bmp.Width, $bmp.Height)
  }
  $side = [Math]::Max($maxX - $minX + 1, $maxY - $minY + 1)
  $cx = [int](($minX + $maxX) / 2)
  $cy = [int](($minY + $maxY) / 2)
  $x0 = [Math]::Max(0, $cx - [int]($side / 2))
  $y0 = [Math]::Max(0, $cy - [int]($side / 2))
  $w = [Math]::Min($side, $bmp.Width - $x0)
  $h = [Math]::Min($side, $bmp.Height - $y0)
  $sq = [Math]::Min($w, $h)
  return [System.Drawing.Rectangle]::new($x0, $y0, $sq, $sq)
}

function Save-FallbackLogo([string]$outPath) {
  $dir = Split-Path -Parent $outPath
  if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  $bmp = $null
  $g = $null
  $ringPen = $null
  $brush = $null
  $cutBrush = $null
  try {
    $bmp = New-Object System.Drawing.Bitmap(512, 512, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = New-HighQualityGraphics $bmp
    $g.Clear([System.Drawing.Color]::Transparent)
    $ringPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 22, 163, 74), 28)
    $g.DrawEllipse($ringPen, 76, 96, 360, 320)
    $outer = [System.Drawing.PointF[]]@(
      [System.Drawing.PointF]::new(204, 72),
      [System.Drawing.PointF]::new(308, 72),
      [System.Drawing.PointF]::new(436, 440),
      [System.Drawing.PointF]::new(350, 440),
      [System.Drawing.PointF]::new(320, 356),
      [System.Drawing.PointF]::new(192, 356),
      [System.Drawing.PointF]::new(162, 440),
      [System.Drawing.PointF]::new(76, 440)
    )
    $brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
      [System.Drawing.Point]::new(256, 72),
      [System.Drawing.Point]::new(256, 440),
      [System.Drawing.Color]::FromArgb(255, 14, 165, 233),
      [System.Drawing.Color]::FromArgb(255, 0, 82, 212)
    )
    $g.FillPolygon($brush, $outer)
    $cut = [System.Drawing.PointF[]]@(
      [System.Drawing.PointF]::new(256, 178),
      [System.Drawing.PointF]::new(294, 294),
      [System.Drawing.PointF]::new(218, 294)
    )
    $cutBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 15, 23, 42))
    $g.FillPolygon($cutBrush, $cut)
    $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
  } finally {
    if ($cutBrush) { $cutBrush.Dispose() }
    if ($brush) { $brush.Dispose() }
    if ($ringPen) { $ringPen.Dispose() }
    if ($g) { $g.Dispose() }
    if ($bmp) { $bmp.Dispose() }
  }
}

function Save-CenteredPng([System.Drawing.Bitmap]$src, [System.Drawing.Rectangle]$crop, [int]$width, [int]$height, [double]$scale, [string]$outPath) {
  $bmp = $null
  $g = $null
  try {
    $bmp = New-Object System.Drawing.Bitmap($width, $height, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = New-HighQualityGraphics $bmp
    $g.Clear([System.Drawing.Color]::Transparent)
    $logoSide = [Math]::Max(8, [int]([Math]::Round([Math]::Min($width, $height) * $scale)))
    $dx = [int](($width - $logoSide) / 2)
    $dy = [int](($height - $logoSide) / 2)
    $destRect = [System.Drawing.Rectangle]::new($dx, $dy, $logoSide, $logoSide)
    $g.DrawImage($src, $destRect, $crop, [System.Drawing.GraphicsUnit]::Pixel)
    $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
  } finally {
    if ($g) { $g.Dispose() }
    if ($bmp) { $bmp.Dispose() }
  }
}

function Save-NsisHeader([System.Drawing.Bitmap]$src, [System.Drawing.Rectangle]$crop, [string]$outPath) {
  $w = 150
  $h = 57
  $bmp = $null
  $g = $null
  $accentBrush = $null
  $linePen = $null
  try {
    $bmp = New-Object System.Drawing.Bitmap($w, $h, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
    $g = New-HighQualityGraphics $bmp
    $g.Clear([System.Drawing.Color]::FromArgb(15, 23, 42))
    $accentBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
      [System.Drawing.Point]::new(0, 0),
      [System.Drawing.Point]::new($w, 0),
      [System.Drawing.Color]::FromArgb(0, 120, 212),
      [System.Drawing.Color]::FromArgb(22, 163, 74)
    )
    $g.FillRectangle($accentBrush, 0, $h - 2, $w, 2)
    $linePen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(30, 41, 59), 1)
    $g.DrawLine($linePen, 0, $h - 3, $w, $h - 3)
    $logoSize = 42
    $destRect = [System.Drawing.Rectangle]::new($w - $logoSize - 10, [int](($h - 2 - $logoSize) / 2), $logoSize, $logoSize)
    $g.DrawImage($src, $destRect, $crop, [System.Drawing.GraphicsUnit]::Pixel)
    $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Bmp)
  } finally {
    if ($linePen) { $linePen.Dispose() }
    if ($accentBrush) { $accentBrush.Dispose() }
    if ($g) { $g.Dispose() }
    if ($bmp) { $bmp.Dispose() }
  }
}

function Save-NsisWelcome([System.Drawing.Bitmap]$src, [System.Drawing.Rectangle]$crop, [string]$outPath) {
  $w = 164
  $h = 314
  $bmp = $null
  $g = $null
  $panelBrush = $null
  $barBrush = $null
  $badgeBrush = $null
  $badgePen = $null
  try {
    $bmp = New-Object System.Drawing.Bitmap($w, $h, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
    $g = New-HighQualityGraphics $bmp
    $panelBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
      [System.Drawing.Point]::new(0, 0),
      [System.Drawing.Point]::new(0, $h),
      [System.Drawing.Color]::FromArgb(15, 23, 42),
      [System.Drawing.Color]::FromArgb(17, 24, 39)
    )
    $g.FillRectangle($panelBrush, 0, 0, $w, $h)
    $barBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
      [System.Drawing.Point]::new($w - 3, 0),
      [System.Drawing.Point]::new($w, $h),
      [System.Drawing.Color]::FromArgb(0, 120, 212),
      [System.Drawing.Color]::FromArgb(22, 163, 74)
    )
    $g.FillRectangle($barBrush, $w - 3, 0, 3, $h)
    $badgeBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(24, 36, 58))
    $badgePen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(51, 65, 85), 1)
    $g.FillEllipse($badgeBrush, 24, 62, 114, 114)
    $g.DrawEllipse($badgePen, 24, 62, 114, 114)
    $logoSize = 84
    $destRect = [System.Drawing.Rectangle]::new(39, 77, $logoSize, $logoSize)
    $g.DrawImage($src, $destRect, $crop, [System.Drawing.GraphicsUnit]::Pixel)
    $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Bmp)
  } finally {
    if ($badgePen) { $badgePen.Dispose() }
    if ($badgeBrush) { $badgeBrush.Dispose() }
    if ($barBrush) { $barBrush.Dispose() }
    if ($panelBrush) { $panelBrush.Dispose() }
    if ($g) { $g.Dispose() }
    if ($bmp) { $bmp.Dispose() }
  }
}

if (-not (Test-Path $sourceLogo)) {
  Write-Host "Source logo not found -- generating fallback at $sourceLogo"
  Save-FallbackLogo $sourceLogo
}

$srcBmp = $null
try {
  $srcBmp = [System.Drawing.Bitmap]::new($sourceLogo)
  $crop = Get-OpaqueBounds $srcBmp

  foreach ($s in @(${ICO_SIZES.join(',')})) {
    $scale = if ($s -le 24) { 0.98 } else { 0.95 }
    Save-CenteredPng $srcBmp $crop $s $s $scale (Join-Path $icoTmpDir ('icon-' + $s + '.png'))
  }

  foreach ($s in @(${TRAY_ICO_SIZES.join(',')})) {
    Save-CenteredPng $srcBmp $crop $s $s 0.98 (Join-Path $icoTmpDir ('tray-' + $s + '.png'))
  }

  foreach ($s in @(${FAVICON_SIZES.join(',')})) {
    $favScale = if ($s -le 24) { 0.98 } else { 0.95 }
    Save-CenteredPng $srcBmp $crop $s $s $favScale (Join-Path $icoTmpDir ('fav-' + $s + '.png'))
  }

  Save-NsisHeader $srcBmp $crop (Join-Path $assetsDir 'nsis-header.bmp')
  Save-NsisWelcome $srcBmp $crop (Join-Path $assetsDir 'nsis-welcome.bmp')

  Save-CenteredPng $srcBmp $crop 50 50 0.84 (Join-Path $msixDir 'StoreLogo.png')
  Save-CenteredPng $srcBmp $crop 44 44 0.84 (Join-Path $msixDir 'Square44x44Logo.png')
  Save-CenteredPng $srcBmp $crop 24 24 0.90 (Join-Path $msixDir 'Square44x44Logo.targetsize-24_altform-unplated.png')
  Save-CenteredPng $srcBmp $crop 48 48 0.88 (Join-Path $msixDir 'Square44x44Logo.targetsize-48_altform-unplated.png')
  Save-CenteredPng $srcBmp $crop 256 256 0.86 (Join-Path $msixDir 'Square44x44Logo.targetsize-256_altform-unplated.png')
  Save-CenteredPng $srcBmp $crop 150 150 0.72 (Join-Path $msixDir 'Square150x150Logo.png')
  Save-CenteredPng $srcBmp $crop 310 150 0.68 (Join-Path $msixDir 'Wide310x150Logo.png')
  Save-CenteredPng $srcBmp $crop 310 310 0.68 (Join-Path $msixDir 'Square310x310Logo.png')
  Save-CenteredPng $srcBmp $crop 620 300 0.62 (Join-Path $msixDir 'SplashScreen.png')
} finally {
  if ($srcBmp) { $srcBmp.Dispose() }
}
`;

  try {
    fs.writeFileSync(psScriptPath, '\ufeff' + psSource, 'utf8');
    runPs(psScriptPath);

    const icoEntries = ICO_SIZES.map((size) => ({
      size,
      data: fs.readFileSync(path.join(icoTmpDir, `icon-${size}.png`)),
    }));
    const icoPath = path.join(ASSETS_DIR, 'spid3r-ide.ico');
    buildIcoFromPngs(icoEntries, icoPath);
    validateIco(icoPath, ICO_SIZES.length);

    console.log('Generated icon & installer visual assets:');
    console.log(`  - ${path.relative(ROOT, icoPath)} (${fs.statSync(icoPath).size} bytes, ${ICO_SIZES.join('/')} px)`);
    console.log(`  - ${path.relative(ROOT, path.join(ASSETS_DIR, 'nsis-header.bmp'))}`);
    console.log(`  - ${path.relative(ROOT, path.join(ASSETS_DIR, 'nsis-welcome.bmp'))}`);
    console.log(`  - ${path.relative(ROOT, MSIX_ASSETS_DIR)} (9 MSIX PNG tiles)`);

    // Tight-cropped company logo for the system tray (DIB frames for .NET Icon).
    const trayIcoPath = path.join(ASSETS_DIR, 'tray.ico');
    buildIcoFromPngFiles(
      TRAY_ICO_SIZES.map((size) => ({
        size,
        data: fs.readFileSync(path.join(icoTmpDir, `tray-${size}.png`)),
      })),
      trayIcoPath
    );

    // Tight-cropped company logo for browser tab / app-window taskbar icon.
    // PNG-compressed frames (Vista+) carry every size up to 256 px, matching
    // the exe icon and giving Windows a crisp taskbar/start-menu shortcut icon.
    const faviconIcoPath = path.join(ROOT, 'public', 'favicon.ico');
    buildIcoFromPngs(
      FAVICON_SIZES.map((size) => ({
        size,
        data: fs.readFileSync(path.join(icoTmpDir, `fav-${size}.png`)),
      })),
      faviconIcoPath
    );
    validateIco(faviconIcoPath, FAVICON_SIZES.length);
    const favicon32Path = path.join(ROOT, 'public', 'favicon-32x32.png');
    fs.copyFileSync(path.join(icoTmpDir, 'fav-32.png'), favicon32Path);

    console.log('Generated tray & favicon assets from company logo (tight-cropped):');
    console.log(`  - ${path.relative(ROOT, trayIcoPath)} (${TRAY_ICO_SIZES.join('/')} px)`);
    console.log(`  - ${path.relative(ROOT, faviconIcoPath)} (${FAVICON_SIZES.join('/')} px)`);
    console.log(`  - ${path.relative(ROOT, favicon32Path)} (32 px)`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
