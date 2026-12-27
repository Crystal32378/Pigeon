#!/usr/bin/env node
// PreToolUse hook：Claude 绕过 Pigeon 直接调 Codex 时拦下来，让它改用 pigeon.mjs。
// 包装层会关 stdin、计时、限并发、按设置决定临时任务、记任务记录，还会把进度报给 Pigeon 应用；直接跑就都没有了。
// 只拦"派活"和"送信"：Bash 里真正执行到的 codex exec / codex e / codex queue，以及 Codex 的 MCP 派活工具。
// 注释、普通参数、heredoc 正文里只是写到这几个字的，放行。codex --version、codex login 之类照常放行；
// 命令本身就是走 pigeon.mjs 的也放行。拆不开的命令退回原来的整串匹配，避免悄悄放行。
// 设置里关掉"统一走包装层"（codex.routeAll = false）就不拦。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let p = {};
try { p = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { process.exit(0); }

// 跨电脑发送前的确认框只能由人来点。命令里给这个变量赋值、想换掉确认程序的，一律拦下（不受下面“统一走包装层”开关影响）。
// 只认赋值（后面跟 =），单纯提到这个名字（比如 grep）不拦。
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

// 原来的整串匹配：拆不开时退回这里，宁可误拦也不悄悄放行。
const OLD_CODEX = /(^|[\s;&|(`])(\S*\/)?codex\s+(exec|e|queue)(\s|$)/;
const oldHit = text => {
  const m = OLD_CODEX.exec(text);
  return m ? (m[3] === 'queue' ? 'queue' : 'exec') : '';
};

const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'for', 'case', 'esac', 'in', '!', '{', '}', 'time', 'coproc', 'function', 'select', '[[', ']]']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'csh', 'tcsh']);
// 这些命令不会把参数当成另一条命令去跑。参数、注释、文档里写到 codex exec 应放行。
const NON_EXEC = new Set(['echo', 'printf', 'grep', 'egrep', 'fgrep', 'rgrep', 'rg', 'git', 'ls', 'cat', 'head', 'tail', 'less', 'more', 'wc', 'tee', 'touch', 'mkdir', 'rmdir', 'rm', 'cp', 'mv', 'ln', 'chmod', 'chown', 'chgrp', 'true', 'false', 'pwd', 'cd', 'pushd', 'popd', 'export', 'unset', 'readonly', 'local', 'declare', 'typeset', 'alias', 'unalias', 'type', 'which', 'whence', 'hash', 'man', 'help', 'history', 'jobs', 'fg', 'bg', 'wait', 'kill', 'sleep', 'date', 'uname', 'whoami', 'id', 'hostname', 'df', 'du', 'stat', 'file', 'diff', 'cmp', 'comm', 'tr', 'od', 'base64', 'jq', 'test', '[']);
const SUDO_VAL = new Set(['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-T', '-U', '-R', '--user', '--group', '--chdir', '--close-from', '--host', '--prompt', '--role', '--type', '--other-user', '--command-timeout']);

const baseName = w => {
  const b = String(w).replace(/\\/g, '/').split('/').pop() || '';
  return b.replace(/\.exe$/i, '');
};
const isAssign = w => /^[A-Za-z_][A-Za-z0-9_]*=/.test(w);
const isFlag = w => w.startsWith('-') && w !== '-';

// 跳过 codex 自己的全局选项，再看第一个非选项是不是 exec / e / queue。
// 不认识的选项：后面那个词如果不是子命令，就当成这个选项的值一起跳过。
function codexHit(argv) {
  let i = 1;
  while (i < argv.length) {
    const t = argv[i];
    if (t === '--') { i++; break; }
    if (isFlag(t)) {
      i++;
      if (!t.includes('=') && i < argv.length && !isFlag(argv[i]) && argv[i] !== 'exec' && argv[i] !== 'e' && argv[i] !== 'queue') i++;
      continue;
    }
    break;
  }
  const sub = argv[i];
  if (sub === 'queue') return 'queue';
  if (sub === 'exec' || sub === 'e') return 'exec';
  return '';
}

function inspect(src, depth = 0) {
  if (depth > 12) return { ok: false, hit: '' };
  const scanned = scan(src, depth);
  if (!scanned.ok) return scanned;
  // shell 会把 heredoc 正文或管道里的文本当脚本执行，正文不能当普通数据跳过
  if (scanned.sawShell) {
    for (const body of scanned.bodies) {
      const inner = inspect(body, depth + 1);
      if (!inner.ok) {
        const h = oldHit(body);
        if (h) scanned.hit = scanned.hit || h;
      } else if (inner.hit) scanned.hit = scanned.hit || inner.hit;
    }
  }
  return scanned;
}

function hitFromWords(words, text, depth, ctx) {
  let i = 0;
  for (;;) {
    while (i < words.length && (isAssign(words[i]) || KEYWORDS.has(words[i]))) i++;
    if (i >= words.length) return { ok: true, hit: '' };
    const cmd = baseName(words[i]);

    if (cmd === 'command') {
      i++;
      let lookup = false;
      while (i < words.length && isFlag(words[i]) && words[i] !== '--') {
        if (words[i] === '-v' || words[i] === '-V' || /^-[^-]*[vV]/.test(words[i])) lookup = true;
        i++;
      }
      if (words[i] === '--') i++;
      if (lookup) return { ok: true, hit: '' };
      continue;
    }
    if (cmd === 'builtin' || cmd === 'nohup' || cmd === 'exec') {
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
        if (a === '-S' || a === '--split-string') {
          const script = words[i + 1];
          return script ? inspect(script, depth + 1) : { ok: true, hit: '' };
        }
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
        if (words[i] === '-c' || words[i] === '--call') {
          const script = words[i + 1];
          return script ? inspect(script, depth + 1) : { ok: true, hit: '' };
        }
        if (words[i] === '-p' || words[i] === '--package') i += 2;
        else i++;
      }
      continue;
    }
    if (cmd === 'stdbuf') {
      i++;
      while (i < words.length && isFlag(words[i])) i++;
      continue;
    }

    if (SHELLS.has(cmd)) {
      ctx.sawShell = true;
      for (let j = i + 1; j < words.length; j++) {
        const a = words[j];
        if (a === '--') continue;
        if (a === '-c' || (/^-[^-]+$/.test(a) && a.includes('c'))) {
          const script = words[j + 1] === '--' ? words[j + 2] : words[j + 1];
          if (script == null) return { ok: true, hit: '' };
          const inner = inspect(script, depth + 1);
          if (!inner.ok) return inner;
          // -c 的脚本如果是命令替换拼出来的，静态看不到真正要跑的字，退回整串匹配
          if (!inner.hit && ctx.hadNested) return { ok: true, hit: oldHit(text) };
          return inner;
        }
        if (!a.startsWith('-') && !a.startsWith('+')) break;
      }
      return { ok: true, hit: oldHit(text) };
    }
    if (cmd === 'eval') {
      ctx.sawShell = true;
      const script = words.slice(i + 1).join(' ');
      if (!script) return { ok: true, hit: '' };
      const inner = inspect(script, depth + 1);
      if (!inner.ok) return inner;
      if (!inner.hit && ctx.hadNested) return { ok: true, hit: oldHit(text) };
      return inner;
    }
    if (cmd === 'codex') return { ok: true, hit: codexHit(words.slice(i)) };
    if (NON_EXEC.has(cmd)) return { ok: true, hit: '' };
    // 不认识的命令：整段仍按原来的整串匹配，避免 foo codex exec 这种漏拦
    return { ok: true, hit: oldHit(text) };
  }
}

function scan(src, depth) {
  let i = 0, hit = '';
  let words = [], word = '', hasWord = false, cmdStart = 0;
  let nested = [];
  const heredocs = [];
  const bodies = [];
  const ctx = { sawShell: false, hadNested: false };
  let quote = '', escape = false, cmdPos = true;

  const fail = () => ({ ok: false, hit: '' });
  const endWord = () => { if (hasWord) { words.push(word); word = ''; hasWord = false; } };
  const takeNested = inner => { nested.push(inner); };
  const endCmd = () => {
    endWord();
    const text = src.slice(cmdStart, i).trim();
    ctx.hadNested = nested.length > 0;
    if (words.length) {
      const r = hitFromWords(words, text, depth, ctx);
      if (!r.ok) return false;
      if (r.hit) hit = hit || r.hit;
    }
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

  const readUntil = (end, allowNest) => {
    let out = '', q = '', esc = false, depthParen = 0;
    while (i < src.length) {
      const c = src[i++];
      if (esc) { out += c; esc = false; continue; }
      if (c === '\\' && q !== "'") { esc = true; continue; }
      if (q) { if (c === q) q = ''; else out += c; continue; }
      if (c === "'" || c === '"') { q = c; continue; }
      if (allowNest && c === '(') { depthParen++; out += c; continue; }
      if (c === end && depthParen === 0) return out;
      if (allowNest && c === ')' && depthParen) { depthParen--; out += c; continue; }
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
        const trimmed = h.strip ? line.replace(/^\t+/, '') : line;
        if (trimmed === h.delim) { if (src[i] === '\n') i++; break; }
        body += line + '\n';
        if (src[i] === '\n') i++;
      }
      bodies.push(body);
      if (!h.quoted) {
        // 未加引号的 heredoc 仍会展开 $(...) 和反引号
        let k = 0;
        while (k < body.length) {
          if (body[k] === '$' && body[k + 1] === '(') {
            const innerSrc = body.slice(k + 2);
            // 在正文里就地取出配对的 )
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
    if (quote === "'") {
      if (c === "'") quote = '';
      else { word += c; hasWord = true; }
      i++; continue;
    }
    if (c === '\\' && quote !== "'") { escape = true; i++; hasWord = true; continue; }

    if (quote === '"') {
      if (c === '"') { quote = ''; i++; continue; }
      if (c === '$' && src[i + 1] === '(') {
        i += 2;
        const inner = readUntil(')', true);
        if (inner == null) return fail();
        takeNested(inner);
        hasWord = true; word += ' ';
        continue;
      }
      if (c === '`') {
        i++;
        const inner = readUntil('`', false);
        if (inner == null) return fail();
        takeNested(inner);
        hasWord = true; word += ' ';
        continue;
      }
      word += c; hasWord = true; i++; continue;
    }

    if (c === "'" || c === '"') { quote = c; hasWord = true; i++; cmdPos = false; continue; }

    if (c === '#' && !hasWord) {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }

    if (c === '$' && src[i + 1] === '(') {
      i += 2;
      const inner = readUntil(')', true);
      if (inner == null) return fail();
      takeNested(inner);
      hasWord = true; word += 'x';
      cmdPos = false;
      continue;
    }
    if (c === '`') {
      i++;
      const inner = readUntil('`', false);
      if (inner == null) return fail();
      takeNested(inner);
      hasWord = true; word += 'x';
      cmdPos = false;
      continue;
    }

    if ((c === '<' || c === '>') && src[i + 1] === '(') {
      i += 2;
      const inner = readUntil(')', true);
      if (inner == null) return fail();
      takeNested(inner);
      hasWord = true; word += 'x';
      cmdPos = false;
      continue;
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

    if (c === '<' && src[i + 1] === '<') {
      endWord();
      i += 2;
      let strip = false;
      if (src[i] === '-') { strip = true; i++; }
      while (src[i] === ' ' || src[i] === '\t') i++;
      let delim = '', quoted = false;
      if (src[i] === "'" || src[i] === '"') {
        quoted = true;
        const q = src[i++];
        while (i < src.length && src[i] !== q) delim += src[i++];
        if (src[i] !== q) return fail();
        i++;
      } else {
        while (i < src.length && !/[\s;&|<>()]/.test(src[i])) delim += src[i++];
      }
      if (!delim) return fail();
      heredocs.push({ delim, strip, quoted });
      cmdPos = false;
      continue;
    }

    // 重定向：丢掉操作符和目标，不当成命令词
    if (c === '>' || c === '<' || ((c === '&' || /\d/.test(c)) && (src[i + 1] === '>' || src[i + 1] === '<'))) {
      endWord();
      if (/\d/.test(c) || c === '&') i++;
      if (src[i] === '>' || src[i] === '<') i++;
      if (src[i] === '>' || src[i] === '&' || src[i] === '<') i++;
      while (src[i] === ' ' || src[i] === '\t') i++;
      if (src[i] === '&' && /\d/.test(src[i + 1] || '')) { i += 2; continue; }
      // 目标词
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
      for (const n of nested) {
        const r = inspect(n, depth + 1);
        if (!r.ok) return fail();
        if (r.hit) hit = hit || r.hit;
      }
      nested = [];
      continue;
    }

    if (c === ';' || c === '&' || c === '|') {
      i++;
      if ((c === '&' || c === '|') && src[i] === c) i++;
      if (c === '|' && src[i] === '&') i++;
      if (!endCmd()) return fail();
      continue;
    }

    if (c === ' ' || c === '\t') { endWord(); i++; continue; }

    if (c === ')' || c === '}') {
      // 子 shell 的 ) 由 readUntil 吃掉；这里遇到多半是 case 分支
      endWord();
      i++;
      if (!endCmd()) return fail();
      continue;
    }

    word += c; hasWord = true; cmdPos = false; i++;
  }

  if (quote || escape) return fail();
  if (!endCmd()) return fail();
  if (heredocs.length && !skipHeredocs()) return fail();
  for (const n of nested) {
    const r = inspect(n, depth + 1);
    if (!r.ok) return fail();
    if (r.hit) hit = hit || r.hit;
  }
  return { ok: true, hit, sawShell: ctx.sawShell, bodies };
}

let hit = '';
if (name === 'Bash' && !viaPigeon) {
  const parsed = inspect(cmd);
  hit = parsed.ok ? parsed.hit : oldHit(cmd);
} else if (/^mcp__codex/i.test(name)) {
  // 只拦开新任务的工具；继续已有对话（codex-reply）放行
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
