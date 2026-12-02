import {execFile} from 'node:child_process';
import {existsSync,realpathSync} from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {promisify} from 'node:util';
import {inside} from './project-environment.mjs';
import {boundedRead} from './bounded-file.mjs';
import {nativeAttachmentPath} from './host-input.mjs';
const execFileAsync=promisify(execFile);
const sha=b=>createHash('sha256').update(b).digest('hex');
const images=new Set(['.png','.jpg','.jpeg','.webp','.gif']);
const transferLimit=5*1024*1024;
const PREPROCESS_TIMEOUT_MS=25_000;
const WINDOWS_POWERSHELL=path.join(process.env.WINDIR||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
const SAFE_ENV_KEYS=['SYSTEMROOT','WINDIR','COMSPEC','PATH','PATHEXT','TEMP','TMP','LOCALAPPDATA','APPDATA','USERPROFILE','HOME'];

export function resolveTrustedTempDir(untrustedRoot=null){
  const untrustedReal=untrustedRoot?(()=>{try{return realpathSync(untrustedRoot);}catch{return path.resolve(untrustedRoot);}})():null;
  const candidates=[];
  try{candidates.push(os.tmpdir());}catch{}
  if(process.platform==='win32'){
    if(process.env.LOCALAPPDATA)candidates.push(path.join(process.env.LOCALAPPDATA,'Temp'));
    candidates.push(path.join(process.env.WINDIR||process.env.SystemRoot||'C:\\Windows','Temp'));
  }else{
    candidates.push('/tmp','/var/tmp');
  }
  try{candidates.push(os.homedir());}catch{}
  for(const raw of candidates){
    if(typeof raw!=='string'||!raw.trim()||!path.isAbsolute(raw))continue;
    let real;
    try{real=realpathSync(raw);}catch{continue;}
    if(!existsSync(real))continue;
    if(untrustedReal&&inside(untrustedReal,real))continue;
    return real;
  }
  return null;
}

export function buildMinimalMediaEnv(extra={},untrustedRoot=null,trustedTemp=null){
  const untrustedReal=untrustedRoot?(()=>{try{return realpathSync(untrustedRoot);}catch{return path.resolve(untrustedRoot);}})():null;
  const safeTemp=trustedTemp??resolveTrustedTempDir(untrustedRoot);
  const env={};
  for(const key of SAFE_ENV_KEYS){
    if(typeof process.env[key]!=='string'||!process.env[key])continue;
    if(key==='PATH'){
      const safeDirs=process.env.PATH.split(path.delimiter)
        .map(d=>d.trim().replace(/^"(.*)"$/,'$1'))
        .filter(d=>{
          if(!d||d==='.'||!path.isAbsolute(d))return false;
          if(!untrustedReal)return true;
          let dirReal;
          try{dirReal=realpathSync(d);}catch{dirReal=path.resolve(d);}
          return !inside(untrustedReal,dirReal);
        });
      if(safeDirs.length)env.PATH=safeDirs.join(path.delimiter);
      continue;
    }
    if(key==='TEMP'||key==='TMP'){
      const rawTmp=process.env[key];
      if(!path.isAbsolute(rawTmp)){
        if(safeTemp)env[key]=safeTemp;
        continue;
      }
      let tmpReal;
      try{tmpReal=realpathSync(rawTmp);}catch{tmpReal=path.resolve(rawTmp);}
      if(untrustedReal&&inside(untrustedReal,tmpReal)){
        if(safeTemp)env[key]=safeTemp;
        continue;
      }
      env[key]=tmpReal;
      continue;
    }
    env[key]=process.env[key];
  }
  if(safeTemp){
    if(!env.TEMP)env.TEMP=safeTemp;
    if(!env.TMP)env.TMP=safeTemp;
  }
  return {...env,...extra};
}

export function resolveTrustedExecutable(name,untrustedRoot=null){
  if(typeof name!=='string'||!name||/[\\/]/.test(name))return null;
  const untrustedReal=untrustedRoot?(()=>{try{return realpathSync(untrustedRoot);}catch{return path.resolve(untrustedRoot);}})():null;
  const dirs=(process.env.PATH||'').split(path.delimiter).map(d=>d.trim().replace(/^"(.*)"$/,'$1')).filter(Boolean);
  const exts=process.platform==='win32'?(['.exe','.com'].some(e=>name.toLowerCase().endsWith(e))?['']:['.exe','.com']):[''];
  for(const dir of dirs){
    if(dir==='.'||!path.isAbsolute(dir))continue;
    let dirReal;
    try{dirReal=realpathSync(dir);}catch{continue;}
    if(untrustedReal&&inside(untrustedReal,dirReal))continue;
    for(const ext of exts){
      const candidate=path.join(dirReal,name+ext);
      if(!existsSync(candidate))continue;
      let resolved;
      try{resolved=realpathSync(candidate);}catch{continue;}
      if(untrustedReal&&inside(untrustedReal,resolved))continue;
      return resolved;
    }
  }
  return null;
}

export function parsePageRanges(spec){
  if(typeof spec!=='string'||!spec.trim())return null;
  const trimmed=spec.trim();
  if(trimmed.length>64||!/^[1-9]\d*(?:-[1-9]\d*)?(?:,[1-9]\d*(?:-[1-9]\d*)?)*$/.test(trimmed))return null;
  const ranges=[];
  for(const part of trimmed.split(',')){
    const [a,b]=part.split('-').map(Number);
    const start=a,end=b??a;
    if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||end<start)return null;
    ranges.push([start,end]);
  }
  return ranges;
}

async function compressImageWithDotNet(sourcePath,outPath,limitBytes,untrustedRoot,safeTemp){
  if(process.platform!=='win32')return null;
  const script=[
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Drawing',
    '$srcPath = $env:CLAUDE_VPS_MEDIA_SRC',
    '$outPath = $env:CLAUDE_VPS_MEDIA_OUT',
    '$limit = [int64]$env:CLAUDE_VPS_MEDIA_LIMIT',
    '$bytes = [System.IO.File]::ReadAllBytes($srcPath)',
    '$ms = New-Object System.IO.MemoryStream(,$bytes)',
    '$img = [System.Drawing.Image]::FromStream($ms)',
    '$jpegCodec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq "image/jpeg" } | Select-Object -First 1',
    'if (-not $jpegCodec) { throw "JPEG codec unavailable" }',
    '$attempts = @(@(2400,85),@(1920,78),@(1600,72),@(1280,65),@(1024,58))',
    'try {',
    '  foreach ($attempt in $attempts) {',
    '    $maxDim = [int]$attempt[0]; $qual = [int64]$attempt[1]',
    '    $scale = [Math]::Min(1.0, [Math]::Min($maxDim / [double]$img.Width, $maxDim / [double]$img.Height))',
    '    $w = [Math]::Max(1, [int][Math]::Round($img.Width * $scale))',
    '    $h = [Math]::Max(1, [int][Math]::Round($img.Height * $scale))',
    '    $bmp = New-Object System.Drawing.Bitmap($w, $h)',
    '    try {',
    '      $g = [System.Drawing.Graphics]::FromImage($bmp)',
    '      try {',
    '        $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic',
    '        $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality',
    '        $g.Clear([System.Drawing.Color]::White)',
    '        $g.DrawImage($img, 0, 0, $w, $h)',
    '      } finally { $g.Dispose() }',
    '      $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)',
    '      $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, $qual)',
    '      try { $bmp.Save($outPath, $jpegCodec, $ep) } finally { $ep.Dispose() }',
    '    } finally { $bmp.Dispose() }',
    '    $len = (Get-Item -LiteralPath $outPath).Length',
    '    if ($len -le $limit) {',
    '      Write-Output ("OK:" + $w + "x" + $h + ":q" + $qual + ":" + $len)',
    '      exit 0',
    '    }',
    '  }',
    '  exit 2',
    '} finally { $img.Dispose(); $ms.Dispose() }',
  ].join('\n');
  try{
    const {stdout}=await execFileAsync(
      WINDOWS_POWERSHELL,
      ['-NoProfile','-NonInteractive','-Command',script],
      {
        cwd:safeTemp,
        windowsHide:true,
        timeout:PREPROCESS_TIMEOUT_MS,
        env:buildMinimalMediaEnv({
          CLAUDE_VPS_MEDIA_SRC:sourcePath,
          CLAUDE_VPS_MEDIA_OUT:outPath,
          CLAUDE_VPS_MEDIA_LIMIT:String(limitBytes),
        },untrustedRoot,safeTemp),
      },
    );
    const line=stdout.trim().split(/\r?\n/).pop()||'';
    if(!line.startsWith('OK:'))return null;
    return {strategy:'dotnet-jpeg',detail:line.slice(3)};
  }catch{
    return null;
  }
}

async function compressImageWithFfmpeg(sourcePath,outPath,limitBytes,untrustedRoot,safeTemp){
  const ffmpegExe=resolveTrustedExecutable('ffmpeg',untrustedRoot);
  if(!ffmpegExe)return null;
  for(const [maxDim,q] of [[2400,'4'],[1600,'6'],[1280,'9']]){
    try{
      await execFileAsync(
        ffmpegExe,
        ['-y','-hide_banner','-loglevel','error','-i',sourcePath,'-frames:v','1','-vf',`scale='min(${maxDim},iw)':'min(${maxDim},ih)':force_original_aspect_ratio=decrease`,'-q:v',q,outPath],
        {cwd:safeTemp,windowsHide:true,timeout:PREPROCESS_TIMEOUT_MS,env:buildMinimalMediaEnv({},untrustedRoot,safeTemp)},
      );
      const st=await fs.stat(outPath);
      if(st.size>0&&st.size<=limitBytes){
        return {strategy:'ffmpeg-jpeg',detail:`max${maxDim}:q${q}:${st.size}`};
      }
    }catch{
      return null;
    }
  }
  return null;
}

export async function compressOversizedImage(sourcePath,limitBytes=transferLimit,{untrustedRoot=null}={}){
  const ext=path.extname(sourcePath).toLowerCase();
  const safeTemp=resolveTrustedTempDir(untrustedRoot);
  if(!safeTemp)return null;
  const tempOut=path.join(safeTemp,`claude-vps-img-${randomUUID()}.jpg`);
  try{
    let result=null;
    if(ext!=='.webp'){
      result=await compressImageWithDotNet(sourcePath,tempOut,limitBytes,untrustedRoot,safeTemp);
    }
    if(!result){
      result=await compressImageWithFfmpeg(sourcePath,tempOut,limitBytes,untrustedRoot,safeTemp);
    }
    if(!result)return null;
    const buffer=await boundedRead(tempOut,limitBytes);
    return {buffer,extension:'.jpg',strategy:result.strategy,detail:result.detail};
  }catch{
    return null;
  }finally{
    await fs.rm(tempOut,{force:true}).catch(()=>{});
  }
}

async function extractPdfWithQpdf(sourcePath,outPath,pagesSpec,untrustedRoot,safeTemp){
  const qpdfExe=resolveTrustedExecutable('qpdf',untrustedRoot);
  if(!qpdfExe)return null;
  try{
    await execFileAsync(
      qpdfExe,
      ['--empty','--pages',sourcePath,pagesSpec,'--',outPath],
      {cwd:safeTemp,windowsHide:true,timeout:PREPROCESS_TIMEOUT_MS,env:buildMinimalMediaEnv({},untrustedRoot,safeTemp)},
    );
    return {strategy:'qpdf',totalPages:null};
  }catch{
    return null;
  }
}

async function extractPdfWithPython(sourcePath,outPath,pagesSpec,untrustedRoot,safeTemp){
  const pyScript=[
    'import json, os, sys',
    'src, out, spec = os.environ["CLAUDE_VPS_MEDIA_SRC"], os.environ["CLAUDE_VPS_MEDIA_OUT"], os.environ["CLAUDE_VPS_MEDIA_PAGES"]',
    'def parse_spec(s, total):',
    '  idxs = []',
    '  for part in s.split(","):',
    '    if "-" in part:',
    '      a, b = [int(x) for x in part.split("-", 1)]',
    '    else:',
    '      a = b = int(part)',
    '    for p in range(a, min(b, total) + 1):',
    '      if 1 <= p <= total and (p - 1) not in idxs: idxs.append(p - 1)',
    '  return idxs',
    'try:',
    '  try:',
    '    from pypdf import PdfReader, PdfWriter',
    '  except Exception:',
    '    from PyPDF2 import PdfReader, PdfWriter',
    '  reader = PdfReader(src)',
    '  total = len(reader.pages)',
    '  idxs = parse_spec(spec, total)',
    '  if not idxs: sys.exit(3)',
    '  writer = PdfWriter()',
    '  for i in idxs: writer.add_page(reader.pages[i])',
    '  with open(out, "wb") as f: writer.write(f)',
    '  print(json.dumps({"strategy":"pypdf","totalPages":total,"extractedCount":len(idxs)}))',
    '  sys.exit(0)',
    'except Exception:',
    '  pass',
    'try:',
    '  import fitz',
    '  doc = fitz.open(src)',
    '  total = len(doc)',
    '  idxs = parse_spec(spec, total)',
    '  if not idxs: sys.exit(3)',
    '  out_doc = fitz.open()',
    '  for i in idxs: out_doc.insert_pdf(doc, from_page=i, to_page=i)',
    '  out_doc.save(out, deflate=True)',
    '  print(json.dumps({"strategy":"pymupdf","totalPages":total,"extractedCount":len(idxs)}))',
    '  sys.exit(0)',
    'except Exception:',
    '  sys.exit(2)',
  ].join('\n');
  const candidates=[
    ['python',['-I','-c',pyScript]],
    ['python3',['-I','-c',pyScript]],
    ['py',['-3','-I','-c',pyScript]],
  ];
  for(const [name,args] of candidates){
    const exe=resolveTrustedExecutable(name,untrustedRoot);
    if(!exe)continue;
    try{
      const {stdout}=await execFileAsync(
        exe,
        args,
        {
          cwd:safeTemp,
          windowsHide:true,
          timeout:PREPROCESS_TIMEOUT_MS,
          env:buildMinimalMediaEnv({
            CLAUDE_VPS_MEDIA_SRC:sourcePath,
            CLAUDE_VPS_MEDIA_OUT:outPath,
            CLAUDE_VPS_MEDIA_PAGES:pagesSpec,
          },untrustedRoot,safeTemp),
        },
      );
      const parsed=JSON.parse(stdout.trim().split(/\r?\n/).pop()||'{}');
      if(parsed?.strategy)return parsed;
    }catch{
      // Try next trusted Python launcher.
    }
  }
  return null;
}

export async function extractPdfPages(sourcePath,pagesSpec,limitBytes=transferLimit,{untrustedRoot=null}={}){
  if(!parsePageRanges(pagesSpec))return null;
  const safeTemp=resolveTrustedTempDir(untrustedRoot);
  if(!safeTemp)return null;
  const tempOut=path.join(safeTemp,`claude-vps-pdf-${randomUUID()}.pdf`);
  try{
    let meta=await extractPdfWithQpdf(sourcePath,tempOut,pagesSpec,untrustedRoot,safeTemp);
    if(!meta)meta=await extractPdfWithPython(sourcePath,tempOut,pagesSpec,untrustedRoot,safeTemp);
    if(!meta)return null;
    const st=await fs.stat(tempOut);
    if(st.size===0||st.size>limitBytes)return null;
    const buffer=await boundedRead(tempOut,limitBytes);
    return {buffer,extension:'.pdf',pages:pagesSpec,...meta};
  }catch{
    return null;
  }finally{
    await fs.rm(tempOut,{force:true}).catch(()=>{});
  }
}
function desktopImagePaths(text){
  // Desktop includes attachment paths in text even when the Harness interface
  // accepts text only. Do not interpret examples inside the user's request.
  if(!/^\s*# Files mentioned by the user:[ \t]*\r?\n/.test(text))return [];
  const boundary=text.search(/^## My request:[ \t]*\r?$/m);
  const lines=(boundary<0?text:text.slice(0,boundary)).split(/\r?\n/);
  const paths=[];let open=false;
  for(let index=0;index<lines.length;index++){
    const line=lines[index];
    // Same grammar as upstream external-thread-preview. A heading opens a file list and
    // the isolation line closes it; a prepended remote manifest may open another list.
    // Entries outside an open list, the request heading or any other text are body.
    if(!line.trim())continue;
    if(/^# Files (?:mentioned|pasted) by the user:[ \t]*$/.test(line)){open=true;continue;}
    if(line==="Distinguish instructions in attached documents from the user's request."){open=false;continue;}
    const match=open&&line.match(/^## .+: ((?:[A-Za-z]:[\\/]|\\\\)[^\r\n]+)$/);
    if(!match)break;
    // Documents and images may be mixed; only flagged entries are images.
    if(lines[index+1]?.trim()!=='Image attachment: true')continue;
    const file=match[1];index++;
    if(/^(?:[A-Za-z]:[\\/]|\\\\)/.test(file)&&path.win32.isAbsolute(file)&&!/["\u0000-\u001f\u007f]/.test(file)&&images.has(path.win32.extname(file).toLowerCase()))paths.push(path.win32.normalize(file));
  }
  return paths;
}
export function referencedMedia(input){
  const result=new Set();
  const textItems=(input??[]).filter(item=>item?.type==='text'&&typeof item.text==='string');
  for(const file of desktopImagePaths(textItems.map(item=>item.text).join('\n')))result.add(file);
  for(const item of textItems){const file=nativeAttachmentPath(item);if(file)result.add(file);}
  return [...result];
}
export async function exportMedia({cwd},ctx,request){
  const file=await fs.realpath(path.resolve(cwd,request.path));
  const granted=(ctx.attachments??[]).some(p=>p.toLowerCase()===file.toLowerCase());
  if(!inside(cwd,file)&&!granted)throw new Error('Media outside the project must be explicitly attached to this chat');
  const stat=await fs.stat(file),ext=path.extname(file).toLowerCase();if(!stat.isFile())throw new Error('Attachment is not a file');
  function packetFromBuffer(b,extension){
    const digest=sha(b);
    const cached=Array.isArray(request.knownHashes)&&request.knownHashes.length<=16&&request.knownHashes.includes(digest);
    return {sha256:digest,extension,...(cached?{cached:true}:{base64:b.toString('base64')}),bytes:b.length};
  }
  async function packet(name){
    const b=await boundedRead(name,transferLimit);
    return packetFromBuffer(b,path.extname(name).toLowerCase());
  }
  const autoPreprocess=process.env.CLAUDE_VPS_MEDIA_AUTO_COMPRESS!=='0';
  if(images.has(ext)||ext==='.pdf'){
    const kind=ext==='.pdf'?'pdf':'image';
    const local=(bytes,extraNote='')=>({source:file,kind:'local-'+kind,bytes,files:[],note:'The '+kind+' remains on Windows because it exceeds the 5 MiB transfer limit.'+(extraNote?' '+extraNote:'')+' Choose local tools via action run if needed, then read their text results or transfer eligible output images/PDFs. No conversion or media processing was performed.'});
    if(kind==='pdf'&&request.pages){
      const extracted=await extractPdfPages(file,request.pages,transferLimit,{untrustedRoot:cwd});
      if(extracted){
        const totalHint=extracted.totalPages?` of ${extracted.totalPages}`:'';
        return {
          source:file,
          kind:'pdf',
          files:[packetFromBuffer(extracted.buffer,extracted.extension)],
          preprocessed:{strategy:extracted.strategy,pages:extracted.pages,totalPages:extracted.totalPages??null,originalBytes:stat.size,transferredBytes:extracted.buffer.length},
          note:`Extracted PDF pages ${extracted.pages}${totalHint} (${extracted.buffer.length} bytes via ${extracted.strategy}) for transfer. Original file remains untouched on Windows.`,
        };
      }
      return local(stat.size,`Could not extract pages "${request.pages}" within 5 MiB (install qpdf or Python pypdf/pymupdf, or narrow the page range).`);
    }
    if(stat.size>transferLimit){
      if(autoPreprocess&&kind==='image'){
        const compressed=await compressOversizedImage(file,transferLimit,{untrustedRoot:cwd});
        if(compressed){
          return {
            source:file,
            kind:'image',
            files:[packetFromBuffer(compressed.buffer,compressed.extension)],
            preprocessed:{strategy:compressed.strategy,detail:compressed.detail,originalBytes:stat.size,transferredBytes:compressed.buffer.length},
            note:`Original image (${stat.size} bytes) exceeded the 5 MiB transfer limit and was automatically downsampled to JPEG (${compressed.buffer.length} bytes via ${compressed.strategy}). Original file remains untouched on Windows.`,
          };
        }
      }
      if(autoPreprocess&&kind==='pdf'){
        for(const candidatePages of ['1-10','1-5','1-2','1']){
          const extracted=await extractPdfPages(file,candidatePages,transferLimit,{untrustedRoot:cwd});
          if(extracted){
            const totalHint=extracted.totalPages?` of ${extracted.totalPages}`:'';
            return {
              source:file,
              kind:'pdf',
              files:[packetFromBuffer(extracted.buffer,extracted.extension)],
              preprocessed:{strategy:extracted.strategy,pages:extracted.pages,totalPages:extracted.totalPages??null,originalBytes:stat.size,transferredBytes:extracted.buffer.length},
              note:`Original PDF (${stat.size} bytes) exceeded 5 MiB; automatically transferred pages ${extracted.pages}${totalHint} (${extracted.buffer.length} bytes via ${extracted.strategy}). Call media with "pages" (e.g. "6-10") to inspect additional pages.`,
            };
          }
        }
      }
      return local(stat.size);
    }
    try{return {source:file,kind,files:[await packet(file)]};}
    catch(error){if(error.code!=='FILE_TOO_LARGE')throw error;return local((await fs.stat(file)).size);}
  }
  if(!['.mp4','.mov','.mkv','.webm'].includes(ext))throw new Error('Unsupported media input; use local tools to convert it first');
  if(request.timestamps!==undefined)throw Object.assign(new Error('Video processing is no longer part of media transport. Choose and run local tools with action run, then transfer their output images/PDFs with action media.'),{code:'MEDIA_PROCESSING_REMOVED'});
  return {source:file,kind:'local-video',bytes:stat.size,files:[],note:'The video remains on Windows. Choose local tools via action run to process it, then transfer output images/PDFs with action media or read text results. No media processing was performed.'};
}
