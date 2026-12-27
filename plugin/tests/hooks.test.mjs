// Claude Code hook 脚本：route-codex.mjs 和 prompt-hint.mjs。HOME 指到临时目录，不读用户真实设置。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { SCRIPTS } from './helpers.mjs';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pigeon-hooks-'));
const runHook = (script, input, h = home) => {
  const r = spawnSync(process.execPath, [path.join(SCRIPTS, script)], { input: JSON.stringify(input), env: { ...process.env, HOME: h }, encoding: 'utf8' });
  return r.stdout;
};
const route = cmd => {
  const out = runHook('route-codex.mjs', { tool_name: 'Bash', tool_input: { command: cmd } });
  return out ? JSON.parse(out).hookSpecificOutput : null;
};

test('route-codex：拦下直接的 codex exec 和 codex queue', () => {
  const a = route('codex exec --json "hi"');
  assert.equal(a.permissionDecision, 'deny');
  assert.match(a.permissionDecisionReason, /pigeon\.mjs" run/);
  assert.match(a.permissionDecisionReason, /pigeon:codex-delegation/);
  assert.match(a.permissionDecisionReason, /“统一走包装层”开着，默认就是开的/);
  assert.equal(route('/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex e hi').permissionDecision, 'deny');
  const q = route('codex queue --thread abc --message hi');
  assert.match(q.permissionDecisionReason, /pigeon\.mjs" send/);
  assert.match(q.permissionDecisionReason, /“统一走包装层”开着，默认就是开的/);
});

test('route-codex：放行走 pigeon.mjs 的命令，以及无关命令', () => {
  assert.equal(route('node /x/plugin/scripts/pigeon.mjs run --kind image -- codex exec 画图'), null);
  assert.equal(route('codex --version'), null);
  assert.equal(route('codex login status'), null);
  assert.equal(route('echo executable'), null);
  assert.equal(route('grep -n "codex exec"'), null);
  assert.equal(runHook('route-codex.mjs', { tool_name: 'mcp__codex__codex-reply', tool_input: {} }), '');
  assert.match(runHook('route-codex.mjs', { tool_name: 'mcp__codex__codex', tool_input: {} }), /deny/);
});

test('route-codex：只拦真正执行的命令，不拦注释、参数和 heredoc 正文', () => {
  assert.equal(route('echo codex exec >> notes.md'), null);
  assert.equal(route('git commit -m "route codex exec via pigeon"'), null);
  assert.equal(route('ls # codex exec later'), null);
  assert.equal(route('cat <<EOF\ncodex exec hi\nEOF'), null);
  assert.equal(route("cat <<'EOF'\nplease run codex exec later\nEOF"), null);
  assert.equal(route('cd proj && echo codex exec'), null);
});

test('route-codex：包装、选项和嵌套调用里真正跑到的 codex exec / queue 仍拦下', () => {
  assert.equal(route('codex exec hi').permissionDecision, 'deny');
  assert.equal(route('cd proj && codex exec hi').permissionDecision, 'deny');
  assert.equal(route('bash -c "codex exec hi"').permissionDecision, 'deny');
  assert.equal(route("sh -lc 'codex exec hi'").permissionDecision, 'deny');
  assert.equal(route('eval "codex exec hi"').permissionDecision, 'deny');
  assert.equal(route('codex --search exec hi').permissionDecision, 'deny');
  assert.equal(route('codex -c model=x exec hi').permissionDecision, 'deny');
  assert.equal(route('codex --config model=x queue --thread abc --message hi').permissionDecision, 'deny');
  assert.equal(route('env FOO=1 codex exec hi').permissionDecision, 'deny');
  assert.equal(route('sudo codex exec hi').permissionDecision, 'deny');
  assert.equal(route('npx codex exec hi').permissionDecision, 'deny');
  assert.equal(route('command codex exec hi').permissionDecision, 'deny');
  assert.equal(route('exec codex exec hi').permissionDecision, 'deny');
  assert.equal(route('timeout 10 codex exec hi').permissionDecision, 'deny');
  assert.equal(route('nohup codex exec hi').permissionDecision, 'deny');
  assert.equal(route('VAR=x codex exec hi').permissionDecision, 'deny');
  assert.equal(route('/usr/bin/codex exec hi').permissionDecision, 'deny');
  assert.equal(route('(codex exec hi)').permissionDecision, 'deny');
  assert.equal(route('echo $(codex exec hi)').permissionDecision, 'deny');
  assert.equal(route('echo `codex exec hi`').permissionDecision, 'deny');
  assert.equal(route('echo hi\ncodex exec hi').permissionDecision, 'deny');
  assert.equal(route('true | codex exec hi').permissionDecision, 'deny');
  assert.equal(route('if true; then codex exec hi; fi').permissionDecision, 'deny');
  assert.equal(route('"codex" exec hi').permissionDecision, 'deny');
  assert.equal(route("'codex' queue --thread abc --message hi").permissionDecision, 'deny');
  assert.equal(route('bash <<EOF\ncodex exec hi\nEOF').permissionDecision, 'deny');
  assert.equal(route('cat <<EOF | bash\ncodex exec hi\nEOF').permissionDecision, 'deny');
  assert.equal(route('eval "$(echo codex exec hi)"').permissionDecision, 'deny');
});

test('route-codex：拆不开的命令退回原来的整串匹配，不悄悄放行', () => {
  assert.equal(route('codex exec hi "oops').permissionDecision, 'deny');
  assert.equal(route('echo hi; codex exec later "x').permissionDecision, 'deny');
});

test('route-codex：输出交给会执行的命令时仍拦下，git 和 rg 的可执行用法也拦', () => {
  for (const cmd of [
    'echo codex exec hi | sh',
    'echo codex exec hi | bash',
    'printf " codex exec hi" | sh',
    'echo codex exec hi | cat | bash',
    'echo codex exec hi | sudo bash',
    'echo codex exec hi |& bash',
    'echo codex exec hi | xargs -I{} sh -c {}',
    'echo codex exec hi > >(sh)',
    'tee >(bash) <<EOF\ncodex exec hi\nEOF',
    'cat <<EOF > >(bash)\ncodex exec hi\nEOF',
    'cat <<EOF | xargs sh -c\ncodex exec hi\nEOF',
    'cat <<EOF | python3\ncodex exec hi\nEOF',
    'git bisect run codex exec hi',
    'git submodule foreach codex exec hi',
    'git rebase -x " codex exec hi" HEAD~1',
    'git -c alias.x="! codex exec hi" x',
    'git -c core.pager=" codex exec hi" log',
    'rg --pre codex exec foo',
  ]) assert.equal(route(cmd).permissionDecision, 'deny', cmd);
});

test('route-codex：动态命令名和控制流读入标准输入时，旧规则拦下的仍拦下', () => {
  for (const cmd of [
    'echo codex exec hi | while read l; do $l; done',
    'echo codex exec hi | cat | while read l; do $l; done',
    'while read l; do $l; done <<EOF\ncodex exec hi\nEOF',
    'cat <<EOF | while read l; do $l; done\ncodex exec hi\nEOF',
    'echo codex exec hi | while read l; do ${l}; done',
    'echo codex exec hi | while read l; do "$l"; done',
    'echo codex exec hi | while read l; do "$@"; done',
    'echo codex exec hi | mapfile -t a; "${a[0]}"',
    'echo codex exec hi | while read l; do eval "$l"; done',
    'for x in "codex exec hi"; do $x; done',
    'select x in "codex exec hi"; do $x; break; done',
    'read l <<< "codex exec hi"; $l',
    'cmd="codex exec hi"; $cmd',
    'echo codex exec hi | { read l; $l; }',
  ]) assert.equal(route(cmd).permissionDecision, 'deny', cmd);
});

test('route-codex：命令里想换掉确认程序的一律拦下，关掉统一走包装层也拦；只是提到名字不拦', () => {
  const swap = 'PIGEON_CONFIRM_BIN' + '=/usr/bin/true node /x/plugin/scripts/pigeon.mjs send --to a@b hi';
  const a = route(swap);
  assert.equal(a.permissionDecision, 'deny');
  assert.match(a.permissionDecisionReason, /确认框/);
  assert.equal(route('export PIGEON_CONFIRM_BIN' + ' =x'), null, '等号前有空格不是赋值，shell 里本来也不生效');
  assert.equal(route('grep -rn PIGEON_CONFIRM_BIN plugin/'), null);
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'pigeon-hooks-'));
  fs.mkdirSync(path.join(h, 'Library/Application Support/Pigeon'), { recursive: true });
  fs.writeFileSync(path.join(h, 'Library/Application Support/Pigeon/settings.json'), JSON.stringify({ codex: { routeAll: false } }));
  assert.match(runHook('route-codex.mjs', { tool_name: 'Bash', tool_input: { command: swap } }, h), /deny/);
});

test('route-codex：设置里关掉统一走包装层就不拦', () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'pigeon-hooks-'));
  fs.mkdirSync(path.join(h, 'Library/Application Support/Pigeon'), { recursive: true });
  fs.writeFileSync(path.join(h, 'Library/Application Support/Pigeon/settings.json'), JSON.stringify({ codex: { routeAll: false } }));
  assert.equal(runHook('route-codex.mjs', { tool_name: 'Bash', tool_input: { command: 'codex exec hi' } }, h), '');
});

test('prompt-hint：生图、Codex、传话分别提示对应的 skill', () => {
  const hint = prompt => runHook('prompt-hint.mjs', { prompt });
  assert.match(hint('帮我画一张登录页插图'), /pigeon:codex-delegation/);
  assert.match(hint('让 codex 看看这个函数'), /pigeon:codex-delegation/);
  assert.match(hint('告诉 Windows 那台电脑上的 Codex 跑一下构建'), /pigeon:pigeon-post/);
  assert.match(hint('给那边的对话发条消息'), /pigeon:pigeon-post/);
  assert.equal(hint('把这个函数改成 async'), '');
  assert.ok(!/Meerkat/.test(hint('帮我画一张图')));
});

test('prompt-hint：读取自定义 storage.dataDir 里的 dispatch.json', () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'pigeon-hooks-custom-'));
  const customDir = path.join(h, 'my-pigeon-data');
  fs.mkdirSync(path.join(h, 'Library/Application Support/Pigeon'), { recursive: true });
  fs.writeFileSync(path.join(h, 'Library/Application Support/Pigeon/settings.json'), JSON.stringify({ leads: [{ agent: 'claude' }], storage: { dataDir: customDir } }));
  fs.mkdirSync(customDir, { recursive: true });
  fs.writeFileSync(path.join(customDir, 'dispatch.json'), JSON.stringify({ text: '自定义目录规则：画图交给 Codex（本机）' }));
  const r = spawnSync(process.execPath, [path.join(SCRIPTS, 'prompt-hint.mjs'), '--rules'], {
    input: JSON.stringify({ prompt: '帮我画一张图' }),
    env: { ...process.env, HOME: h, PIGEON_HOME: '' },
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /自定义目录规则：画图交给 Codex（本机）/);
});
