#!/usr/bin/env node
// PreToolUse hook：Claude 绕过 Pigeon 直接调 Codex 时拦下来，让它改用 pigeon.mjs。
// 只拦真正会执行到的 codex exec / e / queue，以及 Codex 的 MCP 派活工具。
// 旧规则会误拦注释、echo 参数、git commit -m、普通 heredoc；这些在确认不会被拿去执行时放行。
// 拆不开、或输出可能被 shell / git / rg 等再执行时，仍按旧的整串匹配拦下。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let p = {};
try { p = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { process.exit(0); }

if ((p.tool_name || '') === 'Bash' && /PIGEON_CONFIRM_BIN=/.test(String(p.tool_input?.command || ''))) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
      permissionDecisionReason: 'Pigeon：PIGEON_CONFIRM_BIN 只给测试用，不能用它跳过跨电脑发送前的确认。往另一台电脑发消息要用户自己在确认框里点“发出”。' },
  }));
  process.exit(0);
}

const support = path.join(os.homedir(), 'Library/Application Support');
let s = null;
try { s = JSON.parse(fs.readFileSync(path.join(support, 'Pigeon/settings.json'), 'utf8')); } catch {}
if (s && s.codex && s.codex.routeAll === false) process.exit(0);

const wrapper = path.join(path.dirname(fileURLToPath(import.meta.url)), 'pigeon.mjs');
const name = p.tool_name || '';
const cmd = String(p.tool_input?.command || '');
const viaPigeon = cmd.includes('pigeon.mjs');

const OLD_CODEX = /(^|[\s;&|(`])(\S*\/)?codex\s+(exec|e|queue)(\s|$)/;
const oldHit = text => {
  const m = OLD_CODEX.exec(text);
  return m ? (m[3] === 'queue' ? 'queue' : 'exec') : '';
};

const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'for', 'case', 'esac', 'in', '!', '{', '}', 'time', 'coproc', 'function', 'select']);
const FLOW = new Set(['while', 'until', 'for', 'select', 'read', 'mapfile', 'readarray', 'coproc']);
const isDynamicName = w => /[$`]/.test(w);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'csh', 'tcsh']);
const ECHO = new Set(['echo', 'printf']);
const INERT = new Set(['echo', 'printf', 'cat', 'tee', 'ls', 'cd', 'true', 'false', 'pwd', 'head', 'tail', 'wc']);
const EXEC_STDIN = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'csh', 'tcsh', 'python', 'python3', 'node', 'perl', 'ruby', 'xargs', 'ssh']);
const SUDO_VAL = new Set(['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-T', '-U', '-R', '--user', '--group', '--chdir', '--close-from', '--host', '--prompt', '--role', '--type', '--other-user', '--command-timeout']);

const baseName = w => String(w).replace(/\\/g, '/').split('/').pop().replace(/\.exe$/i, '');
const isAssign = w => /^[A-Za-z_][A-Za-z0-9_]*=/.test(w);
const isFlag = w => w.startsWith('-') && w !== '-';

function codexHit(argv) {
  let i = 1;
  while (i < argv.length) {
    const t = argv[i];
    if (t === '--') { i++; break; }
    if (isFlag(t)) {
      i++;
      if (!t.includes('=') && i < argv.length && !isFlag(argv[i]) && !/^(exec|e|queue)$/.test(argv[i])) i++;
      continue;
    }
    break;
  }
  return argv[i] === 'queue' ? 'queue' : /^(exec|e)$/.test(argv[i] || '') ? 'exec' : '';
}

function gitInert(words, i) {
  i++;
  while (i < words.length && isFlag(words[i])) {
    if (words[i] === '-c' || words[i] === '--config' || words[i] === '--exec-path' || words[i].startsWith('-c') || words[i].startsWith('--config=')) return false;
    if (words[i] === '-C' || words[i] === '--git-dir' || words[i] === '--work-tree') i += 2;
    else i++;
  }
  if (words[i] !== 'commit') return false;
  return words.slice(i + 1).some(w => w === '-m' || w === '--message' || w === '-am' || w.startsWith('--message='));
}

function skipPrefix(words) {
  let i = 0;
  for (;;) {
    while (i < words.length && (isAssign(words[i]) || KEYWORDS.has(words[i]))) i++;
    if (i >= words.length) return { i, lookup: false };
    const cmd = baseName(words[i]);
    if (cmd === 'command') {
      i++;
      let lookup = false;
      while (i < words.length && isFlag(words[i]) && words[i] !== '--') {
        if (/^-[^-]*[vV]/.test(words[i]) || words[i] === '-v' || words[i] === '-V') lookup = true;
        i++;
      }
      if (words[i] === '--') i++;
      if (lookup) return { i, lookup: true };
      continue;
    }
    if (cmd === 'builtin' || cmd === 'nohup' || cmd === 'exec' || cmd === 'stdbuf') {
      i++;
      while (i < words.length && isFlag(words[i]) && words[i] !== '--') {
        if (cmd === 'exec' && words[i] === '-a') i++;
        i++;
      }
      if (words[i] === '--') i++;
      continue;
    }
    if (cmd === 'env') {
      i++;
      while (i < words.length) {
        const a = words[i];
        if (a === '--') { i++; break; }
        if (a === '-S' || a === '--split-string') return { i, envS: words[i + 1] || '' };
        if (a === '-u' || a === '--unset' || a === '-C' || a === '--chdir') { i += 2; continue; }
        if (isFlag(a) || isAssign(a)) { i++; continue; }
        break;
      }
      continue;
    }
    if (cmd === 'sudo' || cmd === 'doas') {
      i++;
      while (i < words.length) {
        const a = words[i];
        if (a === '--') { i++; break; }
        if (SUDO_VAL.has(a)) { i += 2; continue; }
        if (isFlag(a)) { i++; continue; }
        break;
      }
      continue;
    }
    if (cmd === 'timeout') {
      i++;
      while (i < words.length && isFlag(words[i])) {
        if (words[i] === '-k' || words[i] === '--kill-after' || words[i] === '-s' || words[i] === '--signal') i += 2;
        else i++;
      }
      if (i < words.length) i++;
      continue;
    }
    if (cmd === 'nice') {
      i++;
      if (words[i] === '-n') i += 2;
      else if (words[i] && /^-\d+$/.test(words[i])) i++;
      continue;
    }
    if (cmd === 'npx' || cmd === 'bunx') {
      i++;
      while (i < words.length && isFlag(words[i])) {
        if (words[i] === '-c' || words[i] === '--call') return { i, npxC: words[i + 1] || '' };
        if (words[i] === '-p' || words[i] === '--package') i += 2;
        else i++;
      }
      continue;
    }
    return { i, lookup: false };
  }
}

function inspect(src, depth = 0) {
  if (depth > 12) return { ok: false, hit: '' };
  return scan(src, depth);
}

function hitFromWords(words, text, depth, ctx) {
  const pre = skipPrefix(words);
  if (pre.lookup) return { ok: true, hit: '' };
  if (pre.envS != null) return inspect(pre.envS, depth + 1);
  if (pre.npxC != null) return inspect(pre.npxC, depth + 1);
  const i = pre.i;
  if (i >= words.length) return { ok: true, hit: '' };
  if (words.some(w => FLOW.has(w) || FLOW.has(baseName(w))) || isDynamicName(words[i])) ctx.uncertain = true;
  if (isDynamicName(words[i])) return { ok: true, hit: oldHit(text) };
  const cmd = baseName(words[i]);
  if (SHELLS.has(cmd)) {
    ctx.sawExecStdin = true;
    for (let j = i + 1; j < words.length; j++) {
      const a = words[j];
      if (a === '--') continue;
      if (a === '-c' || (/^-[^-]+$/.test(a) && a.includes('c'))) {
        const script = words[j + 1] === '--' ? words[j + 2] : words[j + 1];
        if (script == null) return { ok: true, hit: '' };
        const inner = inspect(script, depth + 1);
        if (!inner.ok) return inner;
        if (!inner.hit && ctx.hadNested) return { ok: true, hit: oldHit(text) };
        return inner;
      }
      if (!a.startsWith('-') && !a.startsWith('+')) break;
    }
    return { ok: true, hit: oldHit(text) };
  }
  if (cmd === 'eval') {
    ctx.sawExecStdin = true;
    const script = words.slice(i + 1).join(' ');
    if (!script) return { ok: true, hit: '' };
    const inner = inspect(script, depth + 1);
    if (!inner.ok) return inner;
    if (!inner.hit && ctx.hadNested) return { ok: true, hit: oldHit(text) };
    return inner;
  }
  if (cmd === 'codex') return { ok: true, hit: codexHit(words.slice(i)) };
  if (EXEC_STDIN.has(cmd)) ctx.sawExecStdin = true;
  if (cmd === 'git') {
    const inert = gitInert(words, i);
    return { ok: true, hit: inert ? '' : oldHit(text), inert };
  }
  if (INERT.has(cmd) || ECHO.has(cmd)) return { ok: true, hit: '', inert: true, echo: ECHO.has(cmd) ? words.slice(i + 1).join(' ') : '' };
  return { ok: true, hit: oldHit(text) };
}

function scan(src, depth) {
  let i = 0, hit = '';
  let words = [], word = '', hasWord = false, cmdStart = 0;
  let nested = [];
  const heredocs = [], bodies = [];
  const ctx = { sawExecStdin: false, hadNested: false, uncertain: false };
  const stages = [];
  let quote = '', escape = false, cmdPos = true, pipeNext = false;

  const fail = () => ({ ok: false, hit: '' });
  const endWord = () => { if (hasWord) { words.push(word); word = ''; hasWord = false; } };
  const endCmd = () => {
    endWord();
    const text = src.slice(cmdStart, i).trim();
    ctx.hadNested = nested.length > 0;
    let stage = { hit: '', inert: false, echo: '', text };
    if (words.length) {
      const r = hitFromWords(words, text, depth, ctx);
      if (!r.ok) return false;
      if (r.hit) hit = hit || r.hit;
      stage = { hit: r.hit || '', inert: !!r.inert, echo: r.echo || '', text };
    }
    if (words.length || stage.text) stages.push(stage);
    words = [];
    for (const n of nested) {
      const r = inspect(n, depth + 1);
      if (!r.ok) return false;
      if (r.hit) hit = hit || r.hit;
    }
    nested = [];
    ctx.hadNested = false;
    cmdPos = true;
    cmdStart = i;
    return true;
  };

  const readUntil = (end, nest) => {
    let out = '', q = '', esc = false, d = 0;
    while (i < src.length) {
      const c = src[i++];
      if (esc) { out += c; esc = false; continue; }
      if (c === '\\' && q !== "'") { esc = true; continue; }
      if (q) { if (c === q) q = ''; else out += c; continue; }
      if (c === "'" || c === '"') { q = c; continue; }
      if (nest && c === '(') { d++; out += c; continue; }
      if (c === end && d === 0) return out;
      if (nest && c === ')' && d) { d--; out += c; continue; }
      out += c;
    }
    return null;
  };

  const skipHeredocs = () => {
    while (heredocs.length) {
      const h = heredocs.shift();
      if (src[i] === '\n') i++;
      let body = '';
      for (;;) {
        if (i >= src.length) return false;
        let line = '';
        while (i < src.length && src[i] !== '\n') line += src[i++];
        if ((h.strip ? line.replace(/^\t+/, '') : line) === h.delim) { if (src[i] === '\n') i++; break; }
        body += line + '\n';
        if (src[i] === '\n') i++;
      }
      bodies.push(body);
      if (!h.quoted) {
        let k = 0;
        while (k < body.length) {
          if (body[k] === '$' && body[k + 1] === '(') {
            const innerSrc = body.slice(k + 2);
            let d = 1, p = 0, q = '', esc = false, inner = '';
            while (p < innerSrc.length && d) {
              const c = innerSrc[p++];
              if (esc) { inner += c; esc = false; continue; }
              if (c === '\\' && q !== "'") { esc = true; continue; }
              if (q) { if (c === q) q = ''; inner += c; continue; }
              if (c === "'" || c === '"') { q = c; inner += c; continue; }
              if (c === '(') d++;
              if (c === ')') { d--; if (!d) break; }
              inner += c;
            }
            if (d) return false;
            nested.push(inner);
            k += 2 + inner.length + 1;
            continue;
          }
          if (body[k] === '`') {
            const end = body.indexOf('`', k + 1);
            if (end < 0) return false;
            nested.push(body.slice(k + 1, end));
            k = end + 1;
            continue;
          }
          k++;
        }
      }
    }
    return true;
  };

  while (i < src.length) {
    const c = src[i];
    if (escape) { word += c; hasWord = true; escape = false; i++; cmdPos = false; continue; }
    if (quote === "'") { if (c === "'") quote = ''; else { word += c; hasWord = true; } i++; continue; }
    if (c === '\\' && quote !== "'") { escape = true; i++; hasWord = true; continue; }
    if (quote === '"') {
      if (c === '"') { quote = ''; i++; continue; }
      if (c === '$' && src[i + 1] === '(') { i += 2; const inner = readUntil(')', true); if (inner == null) return fail(); nested.push(inner); hasWord = true; word += ' '; continue; }
      if (c === '`') { i++; const inner = readUntil('`', false); if (inner == null) return fail(); nested.push(inner); hasWord = true; word += ' '; continue; }
      word += c; hasWord = true; i++; continue;
    }
    if (c === "'" || c === '"') { quote = c; hasWord = true; i++; cmdPos = false; continue; }
    if (c === '#' && !hasWord) { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '$' && src[i + 1] === '(') { i += 2; const inner = readUntil(')', true); if (inner == null) return fail(); nested.push(inner); hasWord = true; word += 'x'; cmdPos = false; continue; }
    if (c === '`') { i++; const inner = readUntil('`', false); if (inner == null) return fail(); nested.push(inner); hasWord = true; word += 'x'; cmdPos = false; continue; }
    if ((c === '<' || c === '>') && src[i + 1] === '(') {
      i += 2;
      const inner = readUntil(')', true);
      if (inner == null) return fail();
      nested.push(inner);
      if (c === '>') ctx.sawExecStdin = true;
      hasWord = true; word += 'x'; cmdPos = false; continue;
    }
    if (c === '(' && cmdPos) {
      if (!endCmd()) return fail();
      i++;
      const inner = readUntil(')', true);
      if (inner == null) return fail();
      const r = inspect(inner, depth + 1);
      if (!r.ok) return fail();
      if (r.hit) hit = hit || r.hit;
      cmdPos = false;
      continue;
    }
    if (c === '<' && src[i + 1] === '<' && src[i + 2] !== '<') {
      endWord(); i += 2;
      let strip = false; if (src[i] === '-') { strip = true; i++; }
      while (src[i] === ' ' || src[i] === '\t') i++;
      let delim = '', quoted = false;
      if (src[i] === "'" || src[i] === '"') {
        quoted = true; const q = src[i++];
        while (i < src.length && src[i] !== q) delim += src[i++];
        if (src[i] !== q) return fail();
        i++;
      } else while (i < src.length && !/[\s;&|<>()]/.test(src[i])) delim += src[i++];
      if (!delim) return fail();
      heredocs.push({ delim, strip, quoted });
      cmdPos = false; continue;
    }
    if (c === '>' || c === '<' || ((c === '&' || /\d/.test(c)) && (src[i + 1] === '>' || src[i + 1] === '<'))) {
      endWord();
      if (/\d/.test(c) || c === '&') i++;
      if (src[i] === '>' || src[i] === '<') i++;
      if (src[i] === '>' || src[i] === '&' || src[i] === '<') i++;
      while (src[i] === ' ' || src[i] === '\t') i++;
      if (src[i] === '&' && /\d/.test(src[i + 1] || '')) { i += 2; continue; }
      if (src[i] === '>' && src[i + 1] === '(') continue;
      let tquote = '';
      while (i < src.length) {
        const t = src[i];
        if (tquote) { if (t === tquote) tquote = ''; i++; continue; }
        if (t === "'" || t === '"') { tquote = t; i++; continue; }
        if (!tquote && /[\s;&|<>()]/.test(t)) break;
        i++;
      }
      continue;
    }
    if (c === '\n') {
      i++;
      if (!endCmd()) return fail();
      if (!skipHeredocs()) return fail();
      cmdStart = i;
      for (const n of nested) { const r = inspect(n, depth + 1); if (!r.ok) return fail(); if (r.hit) hit = hit || r.hit; }
      nested = [];
      pipeNext = false;
      continue;
    }
    if (c === ';' || c === '&' || c === '|') {
      const isPipe = c === '|';
      i++;
      if ((c === '&' || c === '|') && src[i] === c) i++;
      if (c === '|' && src[i] === '&') i++;
      if (!endCmd()) return fail();
      pipeNext = isPipe;
      continue;
    }
    if (c === ' ' || c === '\t') { endWord(); i++; continue; }
    if (c === ')' || c === '}') { endWord(); i++; if (!endCmd()) return fail(); continue; }
    word += c; hasWord = true; cmdPos = false; i++;
  }

  if (quote || escape) return fail();
  if (!endCmd()) return fail();
  if (heredocs.length && !skipHeredocs()) return fail();
  cmdStart = i;
  for (const n of nested) { const r = inspect(n, depth + 1); if (!r.ok) return fail(); if (r.hit) hit = hit || r.hit; }

  if (ctx.sawExecStdin) {
    for (const body of bodies) {
      const inner = inspect(body, depth + 1);
      const h = inner.ok ? inner.hit : oldHit(body);
      if (h) hit = hit || h;
    }
    for (const st of stages) {
      if (st.echo) {
        const inner = inspect(st.echo, depth + 1);
        const h = inner.ok ? inner.hit : oldHit(st.echo);
        if (h) hit = hit || h;
      }
    }
  }
  return { ok: true, hit, sawExecStdin: ctx.sawExecStdin, uncertain: ctx.uncertain, bodies, stages };
}

function clearlyInert(parsed) {
  if (!parsed.ok || parsed.sawExecStdin || parsed.uncertain) return false;
  return parsed.stages.every(st => !st.text || st.inert);
}

function looksUncertain(src) {
  return /\b(?:while|until|for|select|read|mapfile|readarray|coproc)\b/.test(src) || /(?:^|[\s;&|(`])["']?\$/.test(src);
}

let hit = '';
if (name === 'Bash' && !viaPigeon) {
  const parsed = inspect(cmd);
  if (!parsed.ok) {
    hit = oldHit(cmd);
    if (!hit && looksUncertain(cmd)) hit = oldHit(cmd.replace(/['"]/g, ' '));
  } else {
    hit = parsed.hit;
    // 命令名是变量或替换，或 while/for/read 这类会把标准输入再执行时，拿不准就保持旧的拦截
    if (!hit && parsed.uncertain) hit = oldHit(cmd) || oldHit(cmd.replace(/['"]/g, ' '));
    if (!hit && oldHit(cmd) && !clearlyInert(parsed)) hit = oldHit(cmd);
  }
} else if (/^mcp__codex/i.test(name)) {
  if (!/reply/i.test(name)) hit = 'exec';
}
if (!hit) process.exit(0);

const reason = hit === 'queue'
  ? [
    'Pigeon：请不要直接用 codex queue 给 Codex 对话发消息，改用 pigeon send（Pigeon 设置里的“统一走包装层”开着，默认就是开的）。',
    `node "${wrapper}" send --to <对话id或标题> "<要说的话>"（远程对话写成 <对话>@<设备>；先用 node "${wrapper}" lofts 看有哪些对话）`,
    'pigeon send 会记任务记录、在后台等回信、防止 agent 之间无限传话。详细流程见 pigeon:pigeon-post skill。',
  ]
  : [
    'Pigeon：请不要直接调用 Codex，改用包装层（Pigeon 设置里的“统一走包装层”开着，默认就是开的）。',
    `把任务说明写进一个临时文件，然后用 Bash 在后台运行：node "${wrapper}" run --kind <image|code|review|general> --title "<短标题>" --cwd <项目目录> --brief-file <说明文件>`,
    '需要临时任务（不在 Codex 应用里留记录）时加 --temp。详细流程见 pigeon:codex-delegation skill。',
  ];

process.stdout.write(JSON.stringify({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason.join('\n') },
}));
process.exit(0);
