// Prepares Windows media for Claude. Older relays still use staged files.
// Originals are never modified; derived copies live in a private temp directory.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { ErrorCode } from '../shared/wire.mjs';

export const MEDIA_LIMIT = 5 * 1024 * 1024;
export const MEDIA_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.pdf']);

const exec = promisify(execFile);
const timeout = 60000;
const pagesPattern = /^\d+(-\d+)?(,\d+(-\d+)?)*$/;
const automaticPages = ['1-20', '1-10', '1-5', '1-2', '1'];

const invalid = message => Object.assign(new Error(message), { code: ErrorCode.INVALID_ARGUMENT });

// The helper runs inside the temp directory, so nothing in the project can shadow it.
async function attempt(command, args, { directory, env, signal, maxBuffer = 1024 * 1024 }) {
  try {
    const { stdout } = await exec(command, args, {
      cwd: directory, windowsHide: true, timeout, signal, maxBuffer, env: { ...process.env, ...env },
    });
    return stdout.trim();
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

const fits = async file => {
  const stat = await fs.stat(file).catch(() => null);
  return stat && stat.size > 0 && stat.size <= MEDIA_LIMIT ? fs.readFile(file) : null;
};

// System.Drawing flattens transparency onto white; ffmpeg covers WebP and non-Windows.
const drawingScript = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$image = [System.Drawing.Image]::FromFile($env:BRIDGE_SOURCE)
$codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object MimeType -eq 'image/jpeg'
foreach ($step in @(@(2400,85), @(1920,78), @(1600,72), @(1280,65), @(1024,58))) {
  $scale = [Math]::Min(1.0, $step[0] / [double][Math]::Max($image.Width, $image.Height))
  $bitmap = [System.Drawing.Bitmap]::new([Math]::Max(1, [int]($image.Width * $scale)), [Math]::Max(1, [int]($image.Height * $scale)))
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  $graphics.InterpolationMode = 'HighQualityBicubic'
  $graphics.Clear([System.Drawing.Color]::White)
  $graphics.DrawImage($image, 0, 0, $bitmap.Width, $bitmap.Height)
  $options = [System.Drawing.Imaging.EncoderParameters]::new(1)
  $options.Param[0] = [System.Drawing.Imaging.EncoderParameter]::new([System.Drawing.Imaging.Encoder]::Quality, [long]$step[1])
  $bitmap.Save($env:BRIDGE_OUTPUT, $codec, $options)
  $graphics.Dispose(); $bitmap.Dispose()
  if ((Get-Item -LiteralPath $env:BRIDGE_OUTPUT).Length -le [long]$env:BRIDGE_LIMIT) { break }
}
$image.Dispose()
`;

async function shrinkImage(source, directory, signal) {
  const output = path.join(directory, 'image.jpg');
  if (process.platform === 'win32' && path.extname(source).toLowerCase() !== '.webp') {
    await attempt('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(drawingScript, 'utf16le').toString('base64')], {
      directory, signal, env: { BRIDGE_SOURCE: source, BRIDGE_OUTPUT: output, BRIDGE_LIMIT: String(MEDIA_LIMIT) },
    });
    const data = await fits(output);
    if (data) return data;
  }
  for (const [size, quality] of [[2400, 4], [1600, 6], [1024, 9]]) {
    await attempt('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', source, '-frames:v', '1',
      '-vf', `scale='min(${size},iw)':'min(${size},ih)':force_original_aspect_ratio=decrease`, '-q:v', String(quality), output], { directory, signal });
    const data = await fits(output);
    if (data) return data;
  }
  return null;
}

const pdfScript = `
import os
source, output, spec = (os.environ[k] for k in ("BRIDGE_SOURCE", "BRIDGE_OUTPUT", "BRIDGE_PAGES"))
try:
    from pypdf import PdfReader, PdfWriter
except ImportError:
    PdfReader = None
    import fitz
if PdfReader:
    reader = PdfReader(source)
    total = len(reader.pages)
else:
    document = fitz.open(source)
    total = len(document)
wanted = []
for part in spec.split(","):
    first, _, last = part.partition("-")
    wanted += [p - 1 for p in range(max(int(first), 1), min(int(last or first), total) + 1) if p - 1 not in wanted]
if wanted:
    if PdfReader:
        writer = PdfWriter()
        for index in wanted:
            writer.add_page(reader.pages[index])
        writer.write(output)
    else:
        result = fitz.open()
        for index in wanted:
            result.insert_pdf(document, from_page=index, to_page=index)
        result.save(output, garbage=3, deflate=True)
print(total)
`;

// Returns { data, total } for the requested pages; data is null when they exceed the limit.
async function extractPages(source, pages, directory, signal) {
  const output = path.join(directory, 'pages.pdf');
  await fs.rm(output, { force: true });
  const env = { BRIDGE_SOURCE: source, BRIDGE_OUTPUT: output, BRIDGE_PAGES: pages };
  for (const [command, prefix] of [['python', []], ['python3', []], ['py', ['-3']]]) {
    const stdout = await attempt(command, [...prefix, '-I', '-c', pdfScript], { directory, signal, env });
    if (stdout === null) continue;
    const total = Number(stdout.split(/\r?\n/).pop());
    if (!await fs.stat(output).catch(() => null)) throw invalid(`Pages ${pages} are outside this PDF (${total} pages)`);
    return { data: await fits(output), total };
  }
  if (await attempt('qpdf', [source, '--pages', '.', pages, '--', output], { directory, signal }) !== null) {
    return { data: await fits(output), total: null };
  }
  throw invalid('PDF page extraction needs Python with pypdf or PyMuPDF, or qpdf, on this machine');
}

// Returns { data, ext, note }; note is set when data is a derived copy of the source.
export async function prepareMedia(source, { pages, signal } = {}) {
  const ext = path.extname(source).toLowerCase();
  if (!MEDIA_EXTENSIONS.has(ext)) throw invalid(`Unsupported media extension: ${ext || '(none)'}`);
  const stat = await fs.stat(source);
  if (!stat.isFile()) throw invalid(`Not a file: ${source}`);
  const pdf = ext === '.pdf';
  if (pages !== undefined && (!pdf || !pagesPattern.test(pages))) {
    throw invalid('pages applies to PDFs and looks like "3", "1-5" or "1-3,8"');
  }
  if (pages === undefined && stat.size <= MEDIA_LIMIT) return { data: await fs.readFile(source), ext, note: null };

  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-vps-media-'));
  try {
    if (!pdf) {
      const data = await shrinkImage(source, directory, signal);
      if (!data) throw invalid(`Image is ${stat.size} bytes and could not be shrunk below 5 MiB (needs ffmpeg for this format)`);
      return { data, ext: '.jpg', note: `Downscaled JPEG copy of a ${stat.size} byte image; the original is unchanged.` };
    }
    for (const range of pages === undefined ? automaticPages : [pages]) {
      const { data, total } = await extractPages(source, range, directory, signal);
      if (!data) continue;
      const of = total ? ` of ${total}` : '';
      return { data, ext, note: `Contains pages ${range}${of}; pass pages to media for others.` };
    }
    throw invalid(pages === undefined
      ? 'Even the first page of this PDF exceeds 5 MiB; render it to an image with run instead'
      : `Pages ${pages} exceed 5 MiB; ask for fewer pages`);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

// MCP images are passed to the model as visual content. Render PDF pages on Windows
// so the document can be inspected without exposing a second general file reader.
const pdfPreviewScript = String.raw`
import base64
import json
import os
import fitz

source = os.environ["BRIDGE_SOURCE"]
spec = os.environ["BRIDGE_PAGES"]
remaining_bytes = int(os.environ["BRIDGE_LIMIT"])
remaining_text = 12000
selected = []
previews = []

try:
    with fitz.open(source) as doc:
        if doc.needs_pass:
            print(json.dumps({"error": "The PDF needs a password."}))
            raise SystemExit
        total = len(doc)
        if spec:
            seen = set()
            for part in spec.split(","):
                first, _, last = part.partition("-")
                for number in range(max(1, int(first)), min(total, int(last or first)) + 1):
                    if number not in seen:
                        seen.add(number)
                        selected.append(number)
        else:
            selected = list(range(1, total + 1))
        for number in selected[:5]:
            page = doc[number - 1]
            scale = min(2, 1400 / max(page.rect.width, page.rect.height))
            pixmap = page.get_pixmap(matrix=fitz.Matrix(scale, scale), colorspace=fitz.csRGB, alpha=False)
            image = pixmap.tobytes("jpeg", jpg_quality=80)
            if len(image) > remaining_bytes:
                break
            text = page.get_text("text", sort=True).strip()[:remaining_text]
            remaining_bytes -= len(image)
            remaining_text -= len(text)
            previews.append({"page": number, "image": base64.b64encode(image).decode("ascii"), "text": text})
        print(json.dumps({"total": total, "selected": len(selected), "previews": previews}))
except (RuntimeError, ValueError, TypeError):
    print(json.dumps({"error": "Could not open or render the PDF."}))
`;

const imageMimeTypes = new Map([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'], ['.gif', 'image/gif'],
]);

export async function inspectMedia(source, { pages, signal } = {}) {
  if (path.extname(source).toLowerCase() !== '.pdf') {
    const { data, ext, note } = await prepareMedia(source, { pages, signal });
    return {
      text: [path.basename(source), note].filter(Boolean).join('\n'),
      images: [{ type: 'image', mimeType: imageMimeTypes.get(ext), data: data.toString('base64') }],
    };
  }
  if (pages !== undefined && (typeof pages !== 'string' || pages.length > 256 || !pagesPattern.test(pages))) {
    throw invalid('pages looks like "3", "1-5" or "1-3,8"');
  }
  const stat = await fs.stat(source);
  if (!stat.isFile()) throw invalid('Expected a PDF file.');
  const tempRoot = await fs.realpath(os.tmpdir());
  const directory = await fs.mkdtemp(path.join(tempRoot, 'claude-vps-pdf-preview-'));
  try {
    const env = { BRIDGE_SOURCE: source, BRIDGE_PAGES: pages ?? '', BRIDGE_LIMIT: String(MEDIA_LIMIT) };
    for (const [command, prefix] of [['python', []], ['python3', []], ['py', ['-3']]]) {
      const stdout = await attempt(command, [...prefix, '-I', '-c', pdfPreviewScript], {
        directory, env, signal, maxBuffer: 8 * 1024 * 1024,
      });
      if (stdout === null) continue;
      const { total, selected, previews, error } = JSON.parse(stdout);
      if (error) throw invalid(error);
      if (!previews.length) throw invalid(selected ? 'PDF previews exceed the media size limit.' : 'No matching PDF pages.');
      const summary = previews.map(({ page, text }) => text ? 'Page ' + page + '\n' + text : 'Page ' + page);
      if (previews.length < selected) summary.push('Request additional pages with the pages parameter.');
      return {
        text: [path.basename(source) + ' (' + total + ' pages)', ...summary].join('\n\n'),
        images: previews.map(({ image }) => ({ type: 'image', mimeType: 'image/jpeg', data: image })),
      };
    }
    throw invalid('PDF previews require Python with PyMuPDF on the Windows machine.');
  } finally {
    if (path.dirname(await fs.realpath(directory)) === tempRoot) await fs.rm(directory, { recursive: true, force: true });
  }
}
