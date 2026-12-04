#!/usr/bin/env node
/**
 * Recursively process the `input/` folder into markdown under `output/`.
 *
 * Rules
 * -----
 * pdf                 -> markdown (@opendocsg/pdf2md)
 * docx                -> markdown (mammoth)
 * doc, rtf, odt...    -> markdown (macOS textutil)
 * video               -> audio in `input-audio/` -> parakeet -> markdown
 * audio               -> audio in `input-audio/` -> parakeet -> markdown
 * plain text files    -> markdown (copied content)
 * anything else       -> copied as-is
 *
 * The folder structure of `input/` is mirrored in `output/` and `input-audio/`.
 * Default paths are resolved relative to the repository root (two levels above
 * `src/`), so the script can be run from anywhere.
 *
 * Transcription uses the `parakeet-mlx` CLI (one process per media file, the
 * model stays in the Hugging Face cache), so it must be on PATH.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import mammoth from 'mammoth';

const require = createRequire(import.meta.url);
const pdf2md = require('@opendocsg/pdf2md') as (input: Buffer) => Promise<string>;

const ROOT = path.resolve(import.meta.dirname, '../..');
const DEFAULT_MODEL = 'mlx-community/parakeet-tdt-0.6b-v3';

const PDF_EXT = new Set(['.pdf']);
const DOCX_EXT = new Set(['.docx']);
const DOC_EXT = new Set(['.doc', '.rtf', '.odt']);
const VIDEO_EXT = new Set(['.mp4', '.mov', '.mkv', '.avi', '.webm', '.m4v', '.flv', '.wmv', '.mpg', '.mpeg', '.ts']);
const AUDIO_EXT = new Set(['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.oga', '.opus', '.wma', '.aiff', '.aif', '.caf']);
const TEXT_EXT = new Set([
  '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.xml', '.yaml', '.yml',
  '.html', '.htm', '.log', '.ini', '.cfg', '.conf', '.toml', '.srt', '.vtt',
]);

const MAX_BUFFER = 1024 * 1024 * 1024;

function log(status: string, message: string): void {
  console.log(`[${status}] ${message}`);
}

function toPosix(file: string): string {
  return file.split(path.sep).join('/');
}

function relKey(file: string, base: string): string {
  return path.relative(base, file);
}

function writeMarkdown(outPath: string, content: string, sourceRel: string): void {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const header = `<!-- source: input/${toPosix(sourceRel)} -->\n\n`;
  fs.writeFileSync(outPath, header + content.trim() + '\n', 'utf8');
}

// --- extractors ---------------------------------------------------------------

async function pdfToMarkdown(file: string): Promise<string> {
  return pdf2md(fs.readFileSync(file));
}

async function docxToMarkdown(file: string): Promise<string> {
  // packaged typings lag behind the implementation (convertToMarkdown exists at runtime)
  const { convertToMarkdown } = mammoth as unknown as {
    convertToMarkdown(
      input: { path: string },
      options?: { styleMap?: string[] },
    ): Promise<{ value: string }>;
  };
  const result = await convertToMarkdown({ path: file }, {
    styleMap: [
      'p.Title => h1:fresh',
      'p.Subtitle => h2:fresh',
    ],
  });
  return result.value;
}

function textutilToText(file: string): string {
  const out = execFileSync('textutil', ['-convert', 'txt', '-stdout', file], { maxBuffer: MAX_BUFFER });
  return out.toString('utf8');
}

function readText(file: string): string {
  const buf = fs.readFileSync(file);
  for (const encoding of ['utf-8', 'windows-1251'] as const) {
    try {
      return new TextDecoder(encoding, { fatal: true }).decode(buf);
    } catch {
      // try the next encoding
    }
  }
  return buf.toString('latin1');
}

// --- media -------------------------------------------------------------------

function extractAudio(src: string, dst: string): void {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const result = spawnSync('ffmpeg', [
    '-y', '-nostdin', '-loglevel', 'error',
    '-i', src,
    '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le',
    dst,
  ], { encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`ffmpeg failed (exit ${result.status}): ${(result.stderr || '').trim()}`);
  }
}

function transcribe(wavPath: string, modelId: string): string {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parakeet-'));
  try {
    const result = spawnSync('parakeet-mlx', [
      wavPath,
      '--model', modelId,
      '--output-dir', tmpDir,
      '--output-format', 'txt',
      '--output-template', '{filename}',
      '--chunk-duration', '120',
      '--overlap-duration', '15',
    ], { stdio: ['ignore', 'inherit', 'inherit'] });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`parakeet-mlx exited with code ${result.status}`);

    const txtPath = path.join(tmpDir, path.parse(wavPath).name + '.txt');
    return fs.readFileSync(txtPath, 'utf8').trim();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// --- pipeline ----------------------------------------------------------------

function isMarkdownSource(ext: string): boolean {
  return PDF_EXT.has(ext) || DOCX_EXT.has(ext) || DOC_EXT.has(ext) || TEXT_EXT.has(ext);
}

function plannedOutPath(src: string, inputDir: string, outputDir: string): string {
  const rel = relKey(src, inputDir);
  const ext = path.extname(src).toLowerCase();
  if (isMarkdownSource(ext) || VIDEO_EXT.has(ext) || AUDIO_EXT.has(ext)) {
    return path.join(outputDir, rel.slice(0, rel.length - ext.length) + '.md');
  }
  return path.join(outputDir, rel);
}

/** Map each source file to a unique output path.
 *
 * Files with the same stem but different extensions would collide on `.md`
 * (e.g. talk.pdf and talk.docx); disambiguate by appending the extension.
 */
function planOutputs(files: string[], inputDir: string, outputDir: string): Map<string, string> {
  const plan = new Map<string, string>();
  const used = new Set<string>();
  for (const src of files) {
    let candidate = plannedOutPath(src, inputDir, outputDir);
    if (used.has(candidate)) {
      const parsed = path.parse(candidate);
      candidate = path.join(parsed.dir, `${parsed.name}.${path.extname(src).toLowerCase().slice(1)}${parsed.ext}`);
    }
    used.add(candidate);
    plan.set(src, candidate);
  }
  return plan;
}

type Status = 'done' | 'skip';

async function processFile(
  src: string,
  outPath: string,
  inputDir: string,
  audioDir: string,
  modelId: string,
  force: boolean,
  cleanAudio: boolean,
): Promise<Status> {
  const rel = relKey(src, inputDir);
  const ext = path.extname(src).toLowerCase();

  if (isMarkdownSource(ext)) {
    if (fs.existsSync(outPath) && !force) return 'skip';
    let content: string;
    if (PDF_EXT.has(ext)) content = await pdfToMarkdown(src);
    else if (DOCX_EXT.has(ext)) content = await docxToMarkdown(src);
    else if (DOC_EXT.has(ext)) content = textutilToText(src);
    else content = readText(src);
    writeMarkdown(outPath, content, rel);
    return 'done';
  }

  if (VIDEO_EXT.has(ext) || AUDIO_EXT.has(ext)) {
    if (fs.existsSync(outPath) && !force) return 'skip';
    const wavPath = path.join(audioDir, path.dirname(rel), path.parse(outPath).name + '.wav');
    extractAudio(src, wavPath);
    const content = transcribe(wavPath, modelId);
    writeMarkdown(outPath, content, rel);
    if (cleanAudio) fs.rmSync(wavPath, { force: true });
    return 'done';
  }

  if (fs.existsSync(outPath) && !force) return 'skip';
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.copyFileSync(src, outPath);
  const stat = fs.statSync(src);
  fs.utimesSync(outPath, stat.atime, stat.mtime);
  return 'done';
}

function iterFiles(inputDir: string): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() || (entry.isSymbolicLink() && fs.statSync(full).isFile())) {
        if (!entry.name.startsWith('.')) files.push(full);
      }
    }
  };
  walk(inputDir);
  return files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

const USAGE = `usage: transcription.ts [-h] [--input INPUT] [--output OUTPUT] [--audio-dir AUDIO_DIR]
                        [--model MODEL] [--force] [--clean-audio]

Recursively convert input/ into markdown under output/.

options:
  -h, --help            show this help message and exit
  --input INPUT         source folder (default: ./input)
  --output OUTPUT       markdown output folder (default: ./output)
  --audio-dir AUDIO_DIR
                        extracted audio folder (default: ./input-audio)
  --model MODEL         parakeet HuggingFace model id
  --force               reprocess even if output exists
  --clean-audio         delete extracted wav after transcription`;

async function main(): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        input: { type: 'string' },
        output: { type: 'string' },
        'audio-dir': { type: 'string' },
        model: { type: 'string' },
        force: { type: 'boolean', default: false },
        'clean-audio': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    }));
  } catch (err) {
    console.error(`error: ${(err as Error).message}`);
    console.error(USAGE);
    return 2;
  }

  if (values.help) {
    console.log(USAGE);
    return 0;
  }

  const inputDir = path.resolve(values.input ?? path.join(ROOT, 'input'));
  const outputDir = path.resolve(values.output ?? path.join(ROOT, 'output'));
  const audioDir = path.resolve(values['audio-dir'] ?? path.join(ROOT, 'input-audio'));
  const modelId = values.model ?? DEFAULT_MODEL;

  if (!fs.statSync(inputDir, { throwIfNoEntry: false })?.isDirectory()) {
    log('FAIL', `input folder not found: ${inputDir}`);
    return 1;
  }

  fs.mkdirSync(outputDir, { recursive: true });
  fs.mkdirSync(audioDir, { recursive: true });

  const files = iterFiles(inputDir);
  const plan = planOutputs(files, inputDir, outputDir);
  log('..', `${files.length} file(s) found in ${inputDir}`);

  const counts = { done: 0, skip: 0, fail: 0 };
  const failures: Array<[string, string]> = [];

  for (const src of files) {
    const rel = relKey(src, inputDir);
    try {
      const status = await processFile(src, plan.get(src)!, inputDir, audioDir, modelId, values.force!, values['clean-audio']!);
      counts[status] += 1;
      if (status === 'done') log('OK', toPosix(rel));
      else log('SKIP', toPosix(rel));
    } catch (err) {
      counts.fail += 1;
      failures.push([rel, (err as Error).message]);
      log('FAIL', `${toPosix(rel)}: ${(err as Error).message}`);
    }
  }

  console.log();
  log('..', `done=${counts.done} skipped=${counts.skip} failed=${counts.fail}`);
  for (const [rel, err] of failures) {
    log('FAIL', `${toPosix(rel)}: ${err}`);
  }
  return counts.fail ? 1 : 0;
}

process.exitCode = await main();
