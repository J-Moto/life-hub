#!/usr/bin/env node
// guard.mjs: PreToolUse hook for Claude Code. Plain Node, no dependencies.
//
// Reads the hook JSON on stdin and answers in one of three ways:
//   deny / ask  -> prints a hookSpecificOutput decision, exit 0
//   no opinion  -> prints nothing, exit 0
//   cannot tell -> short reason on stderr, exit 2 (Claude Code blocks the call)
//
// It fails closed: bad JSON, a missing field or any thrown error is exit 2.
// Reasons are fixed text. The hook never repeats the command or path it was
// given, and it never opens a file: it only calls stat, realpath and access.
//
// Limits: this is text analysis. It cannot see inside a script file, a
// $VARIABLE argument, or code handed to python -c / node -e. The sandbox is the
// backstop for those.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REASON = {
  rmRecursive: 'guard: recursive rm is blocked',
  rmDisguised: 'guard: rm run through a wrapper or a path needs your approval',
  forcePush: 'guard: force push is blocked',
  noVerify: 'guard: skipping git hooks is blocked',
  gitConfig: 'guard: overriding git config for one command is blocked',
  hooksPath: 'guard: git config core.hooksPath is blocked',
  deploy: 'guard: deploys and secret changes are blocked',
  npmPath: 'guard: npm and npx must run by bare name with an unchanged PATH',
  shims: 'guard: the Safe Chain shims for npm and npx are missing',
  unknownCommand: 'guard: the command name is not plain text, so it cannot be checked',
  brace: 'guard: brace expansion in a guarded command cannot be checked',
  shellStdin: 'guard: a shell reading its commands from stdin cannot be checked',
  unparseable: 'guard: the command could not be parsed',
  nesting: 'guard: the command is nested too deeply to check',
  secretFile: 'guard: .env and .dev.vars files are blocked',
  transcript: 'guard: session transcripts are blocked',
  safetyPath: 'guard: this file is part of the safety setup and needs your approval',
};

class BadInput extends Error {}
class ParseError extends Error {}

// ============================================================ shell parsing

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
// In a word's mask, quoted characters are replaced by "Q". What is left is
// what the shell would still expand.
const BRACE = /\{[^{}]*(,|\.\.)[^{}]*\}/;
const GLOB = /[*?[]/;

const newCommand = () => ({ words: [], heredocs: [], herestrings: [] });

// Splits a command line into simple commands. Every command found anywhere,
// including inside $(...), backticks, <(...) and subshells, lands in `out`.
class Parser {
  constructor(src) {
    this.s = src;
    this.i = 0;
    this.out = [];
    this.depth = 0;
    this.noHeredoc = 0; // > 0 while inside (( ... )) where "<<" is a shift
  }

  parse() {
    this.scan(false);
    return this.out;
  }

  child(src) {
    const p = new Parser(src);
    p.depth = this.depth;
    return p;
  }

  // Scans commands until the end of input, or until the ")" that closes the
  // group this call was started for.
  scan(inParen) {
    if (++this.depth > 50) throw new ParseError();
    const s = this.s;
    let cmd = newCommand();
    let cur = null; // word being built
    let expect = null; // what the next word is: 'target' | 'heredoc' | 'herestring'
    let hdStrip = false;
    let hdGlueOk = true;
    let pending = []; // heredocs waiting for their body, this level only
    let caseDepth = 0; // open `case ... esac` statements, this level only

    const word = () => (cur ??= { text: '', mask: '', exp: false, quoted: false });
    // First word of the command after keywords such as `then`, if it is unquoted.
    const reserved = () => {
      const first = cmd.words.find((w) => w.quoted || !KEYWORDS.has(w.text));
      return first && !first.quoted ? first.text : null;
    };
    const endWord = () => {
      if (cur === null) return;
      const w = cur;
      cur = null;
      const was = expect;
      expect = null;
      if (was === 'target') return;
      if (was === 'herestring') return void cmd.herestrings.push(w);
      if (was === 'heredoc') {
        // Skip a heredoc body only when bash certainly reads it as one. In any
        // doubt the following lines are scanned as commands instead.
        const sure =
          hdGlueOk &&
          this.noHeredoc === 0 &&
          !w.exp &&
          IDENT.test(w.text) &&
          !cmd.words.some((x) => x.text.includes('['));
        if (sure) pending.push({ cmd, delim: w.text, quoted: w.quoted, strip: hdStrip });
        return;
      }
      cmd.words.push(w);
    };
    const endCommand = () => {
      endWord();
      expect = null;
      if (caseDepth > 0 && reserved() === 'esac') caseDepth--;
      if (cmd.words.length > 0) this.out.push(cmd);
      cmd = newCommand();
    };

    try {
      while (this.i < s.length) {
        const c = s[this.i];
        const next = s[this.i + 1];

        if (c === '\n') {
          endCommand();
          this.i++;
          if (pending.length > 0) this.readHeredocs(pending);
          pending = [];
          continue;
        }
        if (c === ' ' || c === '\t' || c === '\r') {
          endWord();
          this.i++;
          continue;
        }
        if (c === '#' && cur === null) {
          while (this.i < s.length && s[this.i] !== '\n') this.i++;
          continue;
        }
        if (c === '\\') {
          if (next === '\n') this.i += 2;
          else if (next === undefined) this.i++;
          else {
            const w = word();
            w.text += next;
            w.mask += 'Q';
            w.quoted = true;
            this.i += 2;
          }
          continue;
        }
        if (c === "'") {
          const end = s.indexOf("'", this.i + 1);
          if (end === -1) throw new ParseError();
          const w = word();
          const literal = s.slice(this.i + 1, end);
          w.text += literal;
          w.mask += 'Q'.repeat(literal.length);
          w.quoted = true;
          this.i = end + 1;
          continue;
        }
        if (c === '"') {
          const w = word();
          w.quoted = true;
          this.i++;
          this.readDouble(w);
          continue;
        }
        if (c === '$') {
          this.readDollar(word(), false);
          continue;
        }
        if (c === '`') {
          this.readBacktick(word());
          continue;
        }
        if ((c === '<' || c === '>') && next === '(') {
          const w = word();
          w.exp = true;
          w.mask += 'Q';
          this.i += 2;
          this.scan(true);
          continue;
        }
        if (c === '<' || c === '>' || (c === '&' && next === '>')) {
          // A file descriptor in front of the operator is not a word: 2>, {fd}>
          if (cur && !cur.quoted && (/^\d+$/.test(cur.text) || /^\{[A-Za-z_]\w*\}$/.test(cur.text)))
            cur = null;
          const glued = cur ? cur.text : '';
          endWord();
          const op = ['<<<', '<<-', '<<', '&>>', '&>', '>>', '>&', '>|', '<&', '<>'].find((o) =>
            s.startsWith(o, this.i),
          ) ?? c;
          this.i += op.length;
          if (op === '<<<') expect = 'herestring';
          else if (op === '<<' || op === '<<-') {
            expect = 'heredoc';
            hdStrip = op === '<<-';
            hdGlueOk = !glued.includes('[');
          } else expect = 'target';
          continue;
        }
        if (c === ';') {
          endCommand();
          this.i++;
          if (s[this.i] === ';') this.i++;
          if (s[this.i] === '&') this.i++;
          continue;
        }
        if (c === '&') {
          endCommand();
          this.i += next === '&' ? 2 : 1;
          continue;
        }
        if (c === '|') {
          endCommand();
          this.i += next === '|' || next === '&' ? 2 : 1;
          continue;
        }
        if (c === '(') {
          endCommand();
          this.i++;
          this.scanGroup();
          continue;
        }
        if (c === ')') {
          endWord();
          const first = reserved();
          if (first !== 'esac' && (caseDepth > 0 || first === 'case')) {
            // Inside a case statement the words before ")" are a pattern, not
            // a command. (Anything else there is a syntax error in bash.)
            if (first === 'case') caseDepth++;
            cmd = newCommand();
            expect = null;
            this.i++;
            continue;
          }
          endCommand();
          this.i++;
          if (inParen) return;
          continue;
        }
        const w = word();
        w.text += c;
        w.mask += c;
        this.i++;
      }
      endCommand();
      if (inParen) throw new ParseError(); // ran out before the closing ")"
    } finally {
      this.depth--;
    }
  }

  // Called just after "(" or "$(". A second "(" may start arithmetic, where
  // "<<" is a shift and must not be taken for a heredoc.
  scanGroup() {
    const arithmetic = this.s[this.i] === '(';
    if (arithmetic) this.noHeredoc++;
    try {
      this.scan(true);
    } finally {
      if (arithmetic) this.noHeredoc--;
    }
  }

  readHeredocs(pending) {
    const s = this.s;
    for (const hd of pending) {
      let j = this.i;
      let endOfBody = -1;
      let after = -1;
      while (j <= s.length) {
        const nl = s.indexOf('\n', j);
        const line = s.slice(j, nl === -1 ? s.length : nl);
        if ((hd.strip ? line.replace(/^\t+/, '') : line) === hd.delim) {
          endOfBody = j;
          after = nl === -1 ? s.length : nl + 1;
          break;
        }
        if (nl === -1) break;
        j = nl + 1;
      }
      if (endOfBody === -1) return; // no end marker: scan the lines as commands
      const body = s.slice(this.i, endOfBody);
      this.i = after;
      hd.cmd.heredocs.push(body);
      if (!hd.quoted) this.expansionsOnly(body);
    }
  }

  // Text the shell expands but does not run as commands (an unquoted heredoc
  // body, the inside of ${...}): only $(...) and backticks in it are commands.
  expansionsOnly(text) {
    for (let k = 0; k < text.length; k++) {
      const c = text[k];
      if (c === '\\') {
        k++;
      } else if (c === '$' && text[k + 1] === '(') {
        const p = this.child(text.slice(k + 2));
        p.scanGroup();
        this.out.push(...p.out);
        k += 1 + p.i;
      } else if (c === '`') {
        const { inner, end } = backtickText(text, k);
        this.out.push(...this.child(inner).parse());
        k = end;
      }
    }
  }

  readDouble(w) {
    const s = this.s;
    for (;;) {
      const c = s[this.i];
      if (c === undefined) throw new ParseError();
      if (c === '"') {
        this.i++;
        return;
      }
      if (c === '\\') {
        const n = s[this.i + 1];
        if (n === undefined) throw new ParseError();
        if (n === '\n') {
          this.i += 2;
        } else if ('$`"\\'.includes(n)) {
          w.text += n;
          w.mask += 'Q';
          this.i += 2;
        } else {
          w.text += '\\';
          w.mask += 'Q';
          this.i++;
        }
        continue;
      }
      if (c === '$') {
        this.readDollar(w, true);
        continue;
      }
      if (c === '`') {
        this.readBacktick(w);
        continue;
      }
      w.text += c;
      w.mask += 'Q';
      this.i++;
    }
  }

  readDollar(w, inDouble) {
    const s = this.s;
    const n = s[this.i + 1];
    if (n === '(') {
      this.i += 2;
      this.scanGroup();
      w.exp = true;
      w.text += '$()';
      w.mask += 'QQQ';
      return;
    }
    if (n === '{' || n === '[') {
      // ${...} and the old $[...] arithmetic: kept as text, not commands.
      const end = n === '{' ? matchBrace(s, this.i + 1) : s.indexOf(']', this.i + 2);
      if (end === -1) throw new ParseError();
      this.expansionsOnly(s.slice(this.i + 2, end));
      const raw = s.slice(this.i, end + 1);
      w.exp = true;
      w.text += raw;
      w.mask += 'Q'.repeat(raw.length);
      this.i = end + 1;
      return;
    }
    if (!inDouble && n === "'") {
      // $'...': backslash escapes could spell anything, so treat as unknown.
      let j = this.i + 2;
      while (j < s.length && s[j] !== "'") j += s[j] === '\\' ? 2 : 1;
      if (j >= s.length) throw new ParseError();
      const raw = s.slice(this.i + 2, j);
      if (raw.includes('\\')) w.exp = true;
      w.text += raw;
      w.mask += 'Q'.repeat(raw.length);
      w.quoted = true;
      this.i = j + 1;
      return;
    }
    if (!inDouble && n === '"') {
      w.quoted = true;
      this.i += 2;
      this.readDouble(w);
      return;
    }
    w.text += '$';
    w.mask += 'Q';
    this.i++;
    if (n !== undefined && /[A-Za-z0-9_@*#?!$-]/.test(n)) w.exp = true;
  }

  readBacktick(w) {
    const { inner, end } = backtickText(this.s, this.i);
    this.i = end + 1;
    this.out.push(...this.child(inner).parse());
    w.exp = true;
    w.text += '$()';
    w.mask += 'QQQ';
  }
}

// `start` is the index of the opening backtick. Returns the text inside, with
// the escapes the shell removes, and the index of the closing backtick.
function backtickText(s, start) {
  let inner = '';
  let j = start + 1;
  for (;;) {
    const c = s[j];
    if (c === undefined) throw new ParseError();
    if (c === '`') return { inner, end: j };
    if (c === '\\' && '`\\$'.includes(s[j + 1] ?? ' ')) {
      inner += s[j + 1];
      j += 2;
    } else {
      inner += c;
      j++;
    }
  }
}

// `start` is the index of "{". Returns the index of the matching "}", or -1.
function matchBrace(s, start) {
  let level = 0;
  for (let j = start; j < s.length; j++) {
    const c = s[j];
    if (c === '\\') j++;
    else if (c === "'") {
      j = s.indexOf("'", j + 1);
      if (j === -1) return -1;
    } else if (c === '{') level++;
    else if (c === '}' && --level === 0) return j;
  }
  return -1;
}

// ============================================================ command rules

const GUARDED = new Set(['rm', 'git', 'wrangler', 'npm', 'npx']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'ash']);
const KEYWORDS = new Set(['!', '{', '}', 'if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'time']);
const DECLARE = new Set(['export', 'declare', 'typeset', 'readonly', 'local']);
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)(\[[^\]]*\])?\+?=/;

// Options of wrapper commands that take the next word as their value.
const WRAPPER_VALUES = {
  exec: ['-a'],
  xargs: ['-I', '-n', '-P', '-L', '-s', '-d', '-E', '-a', '--max-args', '--max-procs', '--max-lines', '--max-chars', '--delimiter', '--arg-file', '--eof', '--replace'],
  timeout: ['-k', '-s', '--kill-after', '--signal'],
  nice: ['-n', '--adjustment'],
  stdbuf: ['-i', '-o', '-e', '--input', '--output', '--error'],
  setsid: [],
  ionice: ['-c', '-n', '-p', '--class', '--classdata', '--pid'],
  sudo: ['-u', '-g', '-h', '-p', '-C', '-r', '-t', '-T', '-U', '-D', '-R', '--user', '--group', '--host', '--prompt', '--chdir', '--role', '--type', '--other-user', '--close-from'],
  doas: ['-u', '-C'],
  builtin: [],
  nohup: [],
};

const baseName = (text) => text.slice(text.lastIndexOf('/') + 1);
const isOption = (text) => text.startsWith('-') && text.length > 1;
const abbreviates = (text, full, min) => text.length >= min && full.startsWith(text);

function deny(state, reason) {
  state.deny ??= reason;
}
function ask(state, reason) {
  state.ask ??= reason;
}

function noteAssignment(name, state) {
  if (name === 'PATH') state.setsPath = true;
  if (name.startsWith('GIT_CONFIG')) deny(state, REASON.gitConfig);
}

// Index of the first word that is not an option. A lone "--" is stepped over.
function skipOptions(args, withValue) {
  let i = 0;
  while (i < args.length) {
    const t = args[i].text;
    if (t === '--') return i + 1;
    if (!isOption(t)) break;
    i += withValue.includes(t) ? 2 : 1;
  }
  return i;
}

function checkScript(src, state, depth, disguised) {
  if (depth > 8) return deny(state, REASON.nesting);
  let commands;
  try {
    commands = new Parser(src).parse();
  } catch (err) {
    if (err instanceof ParseError) return deny(state, REASON.unparseable);
    throw err;
  }
  for (const cmd of commands) checkCommand(cmd.words, { cmd, depth, disguised, net: false }, state);
}

// ctx.disguised: the command was reached through a wrapper, a path or another
// shell. ctx.net: it was found among the arguments of an unknown command.
function checkCommand(allWords, ctx, state) {
  const words = allWords.slice();
  for (;;) {
    if (words.length === 0) return;
    const t = words[0];
    if (!t.quoted && KEYWORDS.has(t.text)) {
      words.shift();
      if (t.text === 'time' && words[0]?.text === '-p') words.shift();
      continue;
    }
    const m = ASSIGNMENT.exec(t.text);
    if (!m) break;
    noteAssignment(m[1], state);
    words.shift();
  }

  const head = words[0];
  const args = words.slice(1);
  const isTest = head.text === '[' || head.text === '[[';
  if (head.exp || BRACE.test(head.mask) || (GLOB.test(head.mask) && !isTest))
    return deny(state, REASON.unknownCommand);

  const name = baseName(head.text);
  const hasPath = head.text.includes('/');
  const inner = { ...ctx, disguised: true };
  const sameButDisguised = hasPath ? inner : ctx;

  if (name === 'rm') return checkRm(args, sameButDisguised, state);
  if (name === 'git') return checkGit(args, state);
  if (name === 'wrangler') return checkWrangler(args, state);
  if (name === 'npm' || name === 'npx') return checkNpm(name, hasPath, args, ctx, state);

  if (name === 'command') {
    let i = 0;
    let defaultPath = false;
    for (; i < args.length && /^-[pvV]+$/.test(args[i].text); i++) {
      if (/[vV]/.test(args[i].text)) return; // only asks where a command lives
      defaultPath = true;
    }
    if (args[i]?.text === '--') i++;
    const rest = args.slice(i);
    if (defaultPath && rest[0] && ['npm', 'npx'].includes(baseName(rest[0].text)))
      return deny(state, REASON.npmPath);
    return checkCommand(rest, inner, state);
  }
  if (name === 'env') return checkEnv(args, inner, state);
  if (name === 'timeout') {
    const rest = args.slice(skipOptions(args, WRAPPER_VALUES.timeout));
    return checkCommand(rest.slice(1), inner, state); // rest[0] is the duration
  }
  if (Object.hasOwn(WRAPPER_VALUES, name))
    return checkCommand(args.slice(skipOptions(args, WRAPPER_VALUES[name])), inner, state);
  if (SHELLS.has(name)) return checkShell(args, ctx, state);
  if (name === 'eval')
    return checkScript(args.map((a) => a.text).join(' '), state, ctx.depth + 1, true);
  if (name === 'find') {
    for (let i = 0; i < args.length; i++) {
      if (!['-exec', '-execdir', '-ok', '-okdir'].includes(args[i].text)) continue;
      const tail = [];
      for (i++; i < args.length && args[i].text !== ';' && args[i].text !== '+'; i++)
        tail.push(args[i]);
      checkCommand(tail, inner, state);
    }
    return;
  }
  if (DECLARE.has(name)) {
    for (const a of args) {
      const m = ASSIGNMENT.exec(a.text);
      if (m) noteAssignment(m[1], state);
    }
    return;
  }

  // Safety net for wrappers this hook does not know (watch, flock, busybox...):
  // a guarded command name among the arguments is checked as a command. Only a
  // deny counts here, so `which git` or `ls /bin/rm` stay untouched.
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.exp || isOption(a.text) || !GUARDED.has(baseName(a.text))) continue;
    const askBefore = state.ask;
    checkCommand(args.slice(i), { ...inner, net: true }, state);
    state.ask = askBefore;
  }
}

function checkRm(args, ctx, state) {
  if (args.some((a) => BRACE.test(a.mask))) return deny(state, REASON.brace);
  for (const a of args) {
    const t = a.text;
    if (t === '--') break;
    const recursive = t.startsWith('--')
      ? abbreviates(t, '--recursive', 3)
      : isOption(t) && /[rR]/.test(t);
    if (recursive) return deny(state, REASON.rmRecursive);
  }
  if (ctx.disguised) ask(state, REASON.rmDisguised);
}

const GIT_GLOBAL_VALUES = ['-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--attr-source'];
const COMMIT_VALUES = ['--message', '--file', '--author', '--date', '--reuse-message', '--reedit-message', '--fixup', '--squash', '--template', '--cleanup', '--trailer', '--pathspec-from-file'];
const PUSH_VALUES = ['--repo', '--receive-pack', '--exec', '--push-option'];

function checkGit(args, state) {
  let i = 0;
  for (; i < args.length; i++) {
    const t = args[i].text;
    if (/^-c/.test(t) || t.startsWith('--config-env')) return deny(state, REASON.gitConfig);
    if (GIT_GLOBAL_VALUES.includes(t)) i++;
    else if (!t.startsWith('-')) break;
  }
  const sub = args[i];
  if (!sub) return;
  if (sub.exp || BRACE.test(sub.mask)) return deny(state, REASON.unknownCommand);
  const rest = args.slice(i + 1);
  const dashDash = rest.findIndex((a) => a.text === '--');
  const options = dashDash === -1 ? rest : rest.slice(0, dashDash);

  if (options.some((a) => abbreviates(a.text, '--no-verify', 8)))
    return deny(state, REASON.noVerify);

  if (sub.text === 'commit') {
    if (options.some((a) => BRACE.test(a.mask))) return deny(state, REASON.brace);
    for (let k = 0; k < options.length; k++) {
      const t = options[k].text;
      if (COMMIT_VALUES.includes(t)) k++;
      if (t.startsWith('--') || !isOption(t)) continue;
      for (let c = 1; c < t.length; c++) {
        if (t[c] === 'n') return deny(state, REASON.noVerify);
        if ('mFCct'.includes(t[c])) {
          if (c === t.length - 1) k++; // the value is the next word
          break;
        }
        if ('uS'.includes(t[c])) break; // the rest of the cluster is a value
      }
    }
  } else if (sub.text === 'push') {
    if (rest.some((a) => BRACE.test(a.mask))) return deny(state, REASON.brace);
    if (rest.some((a) => a.text.startsWith('+'))) return deny(state, REASON.forcePush);
    for (let k = 0; k < options.length; k++) {
      const t = options[k].text;
      if (PUSH_VALUES.includes(t)) k++;
      if (t.startsWith('--')) {
        if (t.startsWith('--force') || abbreviates(t, '--force', 5) || abbreviates(t, '--mirror', 3))
          return deny(state, REASON.forcePush);
      } else if (isOption(t)) {
        for (let c = 1; c < t.length; c++) {
          if (t[c] === 'f') return deny(state, REASON.forcePush);
          if (t[c] === 'o') {
            if (c === t.length - 1) k++;
            break;
          }
        }
      }
    }
  } else if (sub.text === 'config') {
    if (rest.some((a) => BRACE.test(a.mask))) return deny(state, REASON.brace);
    if (rest.some((a) => a.text.toLowerCase().startsWith('core.hookspath')))
      return deny(state, REASON.hooksPath);
  }
}

function checkWrangler(args, state) {
  for (const a of args) {
    if (a.text === '--') break;
    if (BRACE.test(a.mask)) return deny(state, REASON.brace);
    if (['deploy', 'secret', 'publish'].includes(a.text)) return deny(state, REASON.deploy);
  }
}

function shimsInPlace(state) {
  state.shims ??= ['npm', 'npx'].every((name) => {
    const file = path.join(state.home, '.safe-chain', 'shims', name);
    try {
      if (!fs.statSync(file).isFile()) return false;
      fs.accessSync(file, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
  return state.shims;
}

function checkNpm(name, hasPath, args, ctx, state) {
  if (!ctx.net) {
    // The hook cannot see the Bash tool's PATH, and its own PATH has no shims.
    // So it checks what it can: bare name, shim files in place, PATH untouched.
    state.sawNpm = true;
    if (hasPath) return deny(state, REASON.npmPath);
    if (!shimsInPlace(state)) return deny(state, REASON.shims);
  }
  if (name === 'npx') return checkPackageRun(args, ctx, state);

  const firstPlain = (from) => {
    let i = from;
    while (i < args.length && args[i].text.startsWith('-')) i++;
    return i;
  };
  const subAt = firstPlain(0);
  const sub = args[subAt]?.text;
  if (['run', 'run-script', 'rum', 'urn'].includes(sub)) {
    if (args[firstPlain(subAt + 1)]?.text === 'deploy') deny(state, REASON.deploy);
  } else if (sub === 'exec' || sub === 'x') {
    checkPackageRun(args.slice(subAt + 1), ctx, state);
  }
}

// npx <pkg> ... and npm exec <pkg> ...: check what the package command would run.
function checkPackageRun(args, ctx, state) {
  let i = 0;
  for (; i < args.length; i++) {
    const t = args[i].text;
    if (t === '--') {
      i++;
      break;
    }
    if (t === '-c' || t === '--call') {
      if (args[i + 1]) checkScript(args[i + 1].text, state, ctx.depth + 1, true);
      return;
    }
    if (t.startsWith('--call=')) return checkScript(t.slice(7), state, ctx.depth + 1, true);
    if (['-p', '--package', '-w', '--workspace'].includes(t)) i++;
    else if (!t.startsWith('-')) break;
  }
  const pkg = args[i];
  if (!pkg) return;
  const at = pkg.text.lastIndexOf('@');
  const bare = baseName(at > 0 ? pkg.text.slice(0, at) : pkg.text);
  const headWord = { text: bare, mask: bare, exp: pkg.exp, quoted: false };
  checkCommand([headWord, ...args.slice(i + 1)], { ...ctx, disguised: true }, state);
}

function checkEnv(args, inner, state) {
  let i = 0;
  for (; i < args.length; i++) {
    const t = args[i].text;
    if (t === '--') {
      i++;
      break;
    }
    if (t === '-S' || t === '--split-string') {
      if (args[i + 1]) checkScript(args[i + 1].text, state, inner.depth + 1, true);
      return;
    }
    if (t.startsWith('--split-string=')) return checkScript(t.slice(15), state, inner.depth + 1, true);
    if (t.startsWith('-S')) return checkScript(t.slice(2), state, inner.depth + 1, true);
    if (['-u', '--unset', '-C', '--chdir'].includes(t)) {
      i++;
      continue;
    }
    if (t.startsWith('-')) continue;
    const m = ASSIGNMENT.exec(t);
    if (!m) break;
    noteAssignment(m[1], state);
  }
  checkCommand(args.slice(i), inner, state);
}

function checkShell(args, ctx, state) {
  let hasC = false;
  let i = 0;
  for (; i < args.length; i++) {
    const t = args[i].text;
    if (t === '--') {
      i++;
      break;
    }
    if (t.startsWith('--')) {
      if (t === '--rcfile' || t === '--init-file') i++;
    } else if ((t.startsWith('-') || t.startsWith('+')) && t.length > 1) {
      if (t.startsWith('-') && t.includes('c')) hasC = true;
      if (/[oO]$/.test(t)) i++;
    } else break;
  }
  const first = args[i];
  if (hasC) {
    if (first) checkScript(first.text, state, ctx.depth + 1, true);
    return;
  }
  if (first) return; // a script file: the hook cannot see inside it
  const { heredocs, herestrings } = ctx.cmd;
  if (heredocs.length === 0 && herestrings.length === 0) return deny(state, REASON.shellStdin);
  for (const body of heredocs) checkScript(body, state, ctx.depth + 1, true);
  for (const w of herestrings) checkScript(w.text, state, ctx.depth + 1, true);
}

function decideCommand(command) {
  const state = { deny: null, ask: null, sawNpm: false, setsPath: false, shims: null, home: os.homedir() };
  checkScript(command, state, 0, false);
  if (state.sawNpm && state.setsPath) deny(state, REASON.npmPath);
  if (state.deny) return { decision: 'deny', reason: state.deny };
  if (state.ask) return { decision: 'ask', reason: state.ask };
  return null;
}

// ============================================================ file rules

const SECRET_SEGMENT = /^\.(env|dev\.vars)/i;
const SECRET_IN_GLOB = /(^|[/{,])\.(env|dev\.vars)/i;
const TRANSCRIPT_AREA = /\/\.claude\/projects(\/|$)/i;
const TOOL_RESULTS = /\/\.claude\/projects\/(.*\/)?tool-results(\/|$)/i;
const SAFETY_FOLDERS = ['.github', '.githooks', '.claude'];
const SAFETY_FILES = ['CLAUDE.md', 'wrangler.jsonc', '.npmrc'];

// Resolves symlinks for the part of the path that exists. Never opens a file.
function realish(abs) {
  const rest = [];
  let cur = abs;
  for (;;) {
    try {
      return path.join(fs.realpathSync(cur), ...rest);
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      rest.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

function pathForms(p, cwd) {
  const expanded = p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p;
  const abs = path.resolve(cwd, expanded);
  return [...new Set([abs, realish(abs)])];
}

const isSecretPath = (p) => p.split('/').some((segment) => SECRET_SEGMENT.test(segment));
const isTranscriptFile = (p) => TRANSCRIPT_AREA.test(p) && p.toLowerCase().endsWith('.jsonl');

function isExistingFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function projectRoots() {
  const fromEnv = process.env.CLAUDE_PROJECT_DIR;
  const root =
    fromEnv && path.isAbsolute(fromEnv)
      ? path.resolve(fromEnv)
      : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  return [...new Set([root, realish(root)])];
}

function isSafetyPath(p) {
  return projectRoots().some((root) => {
    const rel = path.relative(root, p);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return false;
    return SAFETY_FOLDERS.includes(rel.split(path.sep)[0]) || SAFETY_FILES.includes(rel);
  });
}

function optionalString(value) {
  if (value !== undefined && typeof value !== 'string') throw new BadInput();
  return value;
}
function requiredString(value) {
  if (typeof value !== 'string') throw new BadInput();
  return value;
}

function decideFile(tool, toolInput, input) {
  const search = tool === 'Grep' || tool === 'Glob';
  let target;
  if (search) {
    target = optionalString(toolInput.path);
    const glob = optionalString(tool === 'Grep' ? toolInput.glob : toolInput.pattern);
    if (glob !== undefined) {
      if (SECRET_IN_GLOB.test(glob)) return { decision: 'deny', reason: REASON.secretFile };
      if (TRANSCRIPT_AREA.test(glob) && !TOOL_RESULTS.test(glob))
        return { decision: 'deny', reason: REASON.transcript };
    }
    if (target === undefined) return null;
  } else {
    target = requiredString(tool === 'NotebookEdit' ? toolInput.notebook_path : toolInput.file_path);
  }

  const cwd = typeof input.cwd === 'string' && path.isAbsolute(input.cwd) ? input.cwd : process.cwd();
  const forms = pathForms(target, cwd);
  if (forms.some(isSecretPath)) return { decision: 'deny', reason: REASON.secretFile };
  if (forms.some(isTranscriptFile)) return { decision: 'deny', reason: REASON.transcript };
  // A folder search inside the transcript area would read transcripts.
  if (search && forms.some((f) => TRANSCRIPT_AREA.test(f) && !TOOL_RESULTS.test(f) && !isExistingFile(f)))
    return { decision: 'deny', reason: REASON.transcript };
  if (['Edit', 'Write', 'NotebookEdit'].includes(tool) && forms.some(isSafetyPath))
    return { decision: 'ask', reason: REASON.safetyPath };
  return null;
}

// ============================================================ entry point

const FILE_TOOLS = ['Read', 'Edit', 'Write', 'NotebookEdit', 'Grep', 'Glob'];
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function decide(input) {
  if (!isObject(input) || typeof input.tool_name !== 'string') throw new BadInput();
  const tool = input.tool_name;
  const commandTool = tool === 'Bash' || tool === 'Monitor';
  if (!commandTool && !FILE_TOOLS.includes(tool)) return null;
  const toolInput = input.tool_input;
  if (!isObject(toolInput)) throw new BadInput();

  if (commandTool) {
    // Monitor can watch a websocket instead of running a command.
    if (tool === 'Monitor' && toolInput.command === undefined && isObject(toolInput.ws)) return null;
    return decideCommand(requiredString(toolInput.command));
  }
  return decideFile(tool, toolInput, input);
}

function block(reason) {
  process.stderr.write(`guard: blocked, ${reason}\n`);
  process.exitCode = 2;
}

async function main() {
  let raw = '';
  try {
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) raw += chunk;
  } catch {
    return block('the hook input could not be read');
  }
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    return block('the hook input is not valid JSON');
  }
  let verdict;
  try {
    verdict = decide(input);
  } catch (err) {
    if (err instanceof BadInput) return block('the hook input is missing a field it needs');
    return block('the hook hit an internal error');
  }
  if (verdict === null) return;
  process.stdout.write(
    `${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: verdict.decision,
        permissionDecisionReason: verdict.reason,
      },
    })}\n`,
  );
}

main().catch(() => block('the hook hit an internal error'));
