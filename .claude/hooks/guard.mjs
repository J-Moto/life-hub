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
// $VARIABLE argument, or code handed to python -c / node -e. Nor can it see a
// secret file's name that is put together from variables, or a command that
// reads a whole folder without naming the file. The sandbox is the backstop
// for those.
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
  gitConfigKey:
    'guard: git config is limited to reads and to a short list of harmless keys; core.*, include.* and alias.* are blocked',
  gitNoIndex: 'guard: git --no-index is blocked: it reads files outside the repository',
  gitOutput: 'guard: git --output is blocked; redirect the output instead',
  gitOutside: 'guard: git diff with a path or folder outside the project is blocked',
  comment: 'guard: a "#" inside (( )) or [[ ]] cannot be checked',
  heredocEnd: 'guard: a heredoc line that starts with its end marker and a ")" cannot be checked',
  deploy: 'guard: deploys and secret changes are blocked',
  npmPath: 'guard: npm and npx must run by bare name with an unchanged PATH',
  npmForm: 'guard: npm options before the subcommand or script name cannot be checked',
  shims: 'guard: the Safe Chain shims for npm and npx are missing',
  unknownCommand: 'guard: the command name is not plain text, so it cannot be checked',
  brace: 'guard: brace expansion cannot be checked; write the words out',
  shellStdin: 'guard: a shell reading its commands from stdin cannot be checked',
  runsString: 'guard: a command that runs a string or stdin as a script cannot be checked',
  unparseable: 'guard: the command could not be parsed',
  ansiQuote: 'guard: $\'...\' and $"..." quoting cannot be checked',
  param: 'guard: a ${...} with quotes, escapes or braces inside cannot be checked',
  caseHidden: 'guard: a case statement inside a quoted or expanded $(...) cannot be checked',
  heredoc: 'guard: an unquoted heredoc with a backslash at a line end cannot be checked; quote the marker',
  heredocHidden: "guard: this heredoc inside a quoted $(...) cannot be checked; use a plain marker such as <<'EOF'",
  nesting: 'guard: the command is nested too deeply to check',
  safetyBash: 'guard: this command may write to a file that is part of the safety setup and needs your approval',
  secretFile: 'guard: .env and .dev.vars files are blocked',
  transcript: 'guard: session transcripts are blocked',
  safetyPath: 'guard: this file is part of the safety setup and needs your approval',
};

class BadInput extends Error {}
// `reason` is a key of REASON: why the command cannot be checked.
class ParseError extends Error {
  constructor(reason = 'unparseable') {
    super(reason);
    this.reason = reason;
  }
}

// ============================================================ shell parsing

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
// In a word's mask, quoted characters are replaced by "Q". What is left is
// what the shell would still expand.
const BRACE = /\{[^{}]*(,|\.\.)[^{}]*\}/;
const GLOB = /[*?[]/;

// Redirect operators that write to their target.
const WRITE_OPS = ['>', '>>', '>|', '&>', '&>>', '<>', '>&'];

// writes: the targets of output redirects, kept for the safety-path check.
// reads: the targets of every other redirect, kept for the secret-file check.
// redirected: the command has a redirect of any kind. piped: it reads the
// output of the command before it. stdinFile: its stdin comes from "<".
const newCommand = () => ({
  words: [],
  heredocs: [],
  herestrings: [],
  writes: [],
  reads: [],
  redirected: false,
  piped: false,
  stdinFile: false,
});

// Splits a command line into simple commands. Every command found anywhere,
// including inside $(...), backticks, <(...) and subshells, lands in `out`.
class Parser {
  constructor(src) {
    this.s = src;
    this.i = 0;
    this.out = [];
    this.depth = 0;
    this.noHeredoc = 0; // > 0 while inside (( ... )) where "<<" is a shift
    this.noComment = 0; // > 0 while inside a ( ... ) of a [[ ... ]] test
    // > 0 while inside a $(...) that sits in double quotes, ${...} or a heredoc
    // body. If the parser misjudged where such a $(...) ends, the rest would be
    // read as plain text and never checked, so anything doubtful is denied there.
    this.hidden = 0;
  }

  parse() {
    this.scan(false);
    return this.out;
  }

  child(src) {
    const p = new Parser(src);
    p.depth = this.depth;
    p.hidden = this.hidden;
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
    let targetOp = ''; // the redirect operator the next word belongs to
    let hdStrip = false;
    let hdGlueOk = true;
    let pending = []; // heredocs waiting for their body, this level only
    let caseDepth = 0; // open `case ... esac` statements, this level only
    // True where a case statement expects a pattern: after `case WORD in` and
    // after `;;`. The words up to the next ")" are a pattern, not a command.
    let casePattern = false;
    let inTest = false; // between `[[` and `]]`, also across the groups inside

    const word = () => (cur ??= { text: '', mask: '', exp: false, quoted: false });
    const plain = (w, text) => w !== undefined && !w.quoted && w.text === text;
    // True when the command so far is exactly `case WORD in`, after keywords.
    // After a redirect bash takes `case` as a plain command name.
    const caseHeader = () => {
      const k = cmd.words.findIndex((w) => w.quoted || !KEYWORDS.has(w.text));
      return (
        k !== -1 &&
        !cmd.redirected &&
        cmd.words.length === k + 3 &&
        plain(cmd.words[k], 'case') &&
        plain(cmd.words[k + 2], 'in')
      );
    };
    const endWord = () => {
      if (cur === null) return;
      const w = cur;
      cur = null;
      const was = expect;
      expect = null;
      if (was === 'target') {
        const toDescriptor = targetOp === '>&' && /^(\d+|-)$/.test(w.text); // 2>&1, >&-
        if (WRITE_OPS.includes(targetOp) && !toDescriptor) cmd.writes.push(w);
        else cmd.reads.push(w);
        return;
      }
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
        // Scanning the body as commands could end a hidden $(...) too early.
        else if (this.hidden > 0) throw new ParseError('heredocHidden');
        return;
      }
      cmd.words.push(w);
      // The ")" of a case pattern can be mistaken for the end of a $(...).
      if (this.hidden > 0 && plain(w, 'case')) throw new ParseError('caseHidden');
      if (plain(w, '[[')) inTest = true;
      else if (plain(w, ']]')) inTest = false;
      if (caseHeader()) {
        caseDepth++;
        casePattern = true;
        cmd = newCommand();
      } else if (caseDepth > 0 && cmd.words.length === 1 && plain(w, 'esac')) {
        caseDepth--;
        casePattern = false;
      }
    };
    const endCommand = () => {
      endWord();
      expect = null;
      // A redirect alone is kept too: $(< file) reads the file.
      if (cmd.words.length > 0 || cmd.writes.length > 0 || cmd.reads.length > 0) this.out.push(cmd);
      cmd = newCommand();
    };

    try {
      while (this.i < s.length) {
        const c = s[this.i];
        const next = s[this.i + 1];

        if (casePattern && ';&<>\n|()'.includes(c)) {
          endWord(); // the word may be `esac`, which ends pattern mode
          if (casePattern && (c === '|' || c === ')' || (c === '(' && cmd.words.length === 0))) {
            // "a|b)" and "(a)": pattern words are dropped, ")" starts the body.
            cmd = newCommand();
            if (c === ')') casePattern = false;
            this.i++;
            continue;
          }
          // Bash accepts nothing else before the ")" of a pattern. Carrying on
          // could drop a real command as if it were a pattern.
          if (casePattern && c !== '(' && (c !== '\n' || cmd.words.length > 0)) throw new ParseError();
        }
        if (c === '\n') {
          endCommand();
          this.i++;
          if (pending.length > 0) this.readHeredocs(pending, inParen);
          pending = [];
          continue;
        }
        if (c === ' ' || c === '\t' || c === '\r') {
          endWord();
          this.i++;
          continue;
        }
        if (c === '#' && cur === null) {
          // Bash reads (( ... )) and a [[ ... ]] test as raw text with no
          // comments, so skipping the rest of the line could skip a command.
          if (inTest || this.noComment > 0 || this.noHeredoc > 0) throw new ParseError('comment');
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
          w.procsub = true;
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
          cmd.redirected = true;
          if (c === '<' && !s.startsWith('<<', this.i)) cmd.stdinFile = true; // < <& <>
          const op = ['<<<', '<<-', '<<', '&>>', '&>', '>>', '>&', '>|', '<&', '<>'].find((o) =>
            s.startsWith(o, this.i),
          ) ?? c;
          this.i += op.length;
          if (op === '<<<') expect = 'herestring';
          else if (op === '<<' || op === '<<-') {
            expect = 'heredoc';
            hdStrip = op === '<<-';
            hdGlueOk = !glued.includes('[');
          } else {
            expect = 'target';
            targetOp = op;
          }
          continue;
        }
        if (c === ';') {
          endCommand();
          this.i++;
          const arm = s[this.i] === ';' || s[this.i] === '&'; // ;; ;& ;;&
          if (s[this.i] === ';') this.i++;
          if (s[this.i] === '&') this.i++;
          if (arm && caseDepth > 0) casePattern = true;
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
          if (next !== '|') cmd.piped = true;
          continue;
        }
        if (c === '(') {
          endCommand();
          this.i++;
          if (inTest) this.noComment++;
          try {
            this.scanGroup();
          } finally {
            if (inTest) this.noComment--;
          }
          continue;
        }
        if (c === ')') {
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

  readHeredocs(pending, inParen) {
    const s = this.s;
    for (const hd of pending) {
      let j = this.i;
      let endOfBody = -1;
      let after = -1;
      while (j <= s.length) {
        const nl = s.indexOf('\n', j);
        const whole = s.slice(j, nl === -1 ? s.length : nl);
        const line = hd.strip ? whole.replace(/^\t+/, '') : whole;
        if (line === hd.delim) {
          endOfBody = j;
          after = nl === -1 ? s.length : nl + 1;
          break;
        }
        // Inside $(...) bash also ends the heredoc at "MARKER)", which closes
        // the $(...) as well. This parser would read on to the next marker.
        if (inParen && line.startsWith(hd.delim) && /^[ \t]*\)/.test(line.slice(hd.delim.length)))
          throw new ParseError('heredocEnd');
        if (nl === -1) break;
        j = nl + 1;
      }
      if (endOfBody === -1) {
        if (this.hidden > 0) throw new ParseError('heredocHidden');
        return; // no end marker: scan the lines as commands
      }
      const body = s.slice(this.i, endOfBody);
      // In an unquoted heredoc bash joins a line that ends in a backslash with
      // the next one before it looks for the end marker, so it may stop earlier
      // than this parser does.
      if (!hd.quoted && body.includes('\\\n')) throw new ParseError('heredoc');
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
        p.hidden++; // the rest of `text` is not scanned as commands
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
      if (inDouble) this.hidden++;
      try {
        this.scanGroup();
      } finally {
        if (inDouble) this.hidden--;
      }
      w.exp = true;
      w.text += '$()';
      w.mask += 'QQQ';
      return;
    }
    if (n === '{' || n === '[') {
      // ${...} and the old $[...] arithmetic: kept as text, not commands. Only a
      // simple body is understood: it ends at the first closing character. With
      // a quote, an escape, a backtick or an opening brace inside, bash may end
      // it somewhere else, so that is denied.
      const end = s.indexOf(n === '{' ? '}' : ']', this.i + 2);
      if (end === -1) throw new ParseError();
      const body = s.slice(this.i + 2, end);
      if (/['"\\`{]/.test(body) || (n === '[' && body.includes('['))) throw new ParseError('param');
      this.expansionsOnly(body);
      const raw = s.slice(this.i, end + 1);
      w.exp = true;
      w.text += raw;
      w.mask += 'Q'.repeat(raw.length);
      this.i = end + 1;
      return;
    }
    // $'...' can spell any character with escapes; $"..." is its locale twin.
    if (!inDouble && (n === "'" || n === '"')) throw new ParseError('ansiQuote');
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

// ============================================================ command rules

const GUARDED = new Set(['rm', 'git', 'wrangler', 'npm', 'npx']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'ash']);
const KEYWORDS = new Set(['!', '{', '}', 'if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'time']);
const DECLARE = new Set(['export', 'declare', 'typeset', 'readonly', 'local']);
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)(\[[^\]]*\])?\+?=/;
// Commands that run a string, a file or stdin as shell commands in a way this
// hook does not follow. They are denied whatever their arguments are.
const RUNS_STRING = new Set([
  '.', 'source', 'trap', 'watch', 'strace', 'ltrace', 'busybox', 'toybox', 'flock', 'chronic',
  'parallel', 'script', 'su', 'runuser', 'chroot', 'nsenter', 'unshare', 'systemd-run', 'entr', 'expect',
]);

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
    if (err instanceof ParseError) return deny(state, REASON[err.reason] ?? REASON.unparseable);
    throw err;
  }
  // After a cd, a relative path no longer says where it points.
  if (commands.some((c) => c.words.some((w) => ['cd', 'pushd', 'popd'].includes(w.text))))
    state.cwdMoved = true;
  for (const cmd of commands) {
    const named = [...cmd.words, ...cmd.writes, ...cmd.reads];
    // Brace expansion can turn one word into any list of words.
    if (named.some((w) => BRACE.test(w.mask))) deny(state, REASON.brace);
    if ([...named, ...cmd.herestrings].some(namesSecret)) deny(state, REASON.secretFile);
    if (cmd.writes.some((w) => safetyTouch(w, state) === 'inside')) ask(state, REASON.safetyBash);
    checkCommand(cmd.words, { cmd, depth, disguised, net: false }, state);
  }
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

  if (RUNS_STRING.has(name)) return deny(state, REASON.runsString);
  // A heredoc handed to an interpreter is its script, not text.
  const scripts = INTERPRETERS.has(name) ? ctx.cmd.heredocs : [];
  if (scripts.some((body) => SECRET_MENTION.test(body.replaceAll('\\', ''))))
    return deny(state, REASON.secretFile);
  if (!ctx.net) checkSafetyArgs(name, args, state);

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
      if (args[i].text.endsWith('dir')) state.cwdMoved = true; // runs in the folder of each match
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

  // Safety net for wrappers this hook does not know: a guarded command name,
  // a shell or eval among the arguments is checked as a command. Only a deny
  // counts here, so `which git` or `ls /bin/rm` stay untouched.
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const base = baseName(a.text);
    if (a.exp || isOption(a.text)) continue;
    if (!GUARDED.has(base) && !SHELLS.has(base) && base !== 'eval') continue;
    if (SHELLS.has(base) && READERS.has(name)) continue; // `ps aux | grep bash`
    const askBefore = state.ask;
    checkCommand(args.slice(i), { ...inner, net: true }, state);
    state.ask = askBefore;
  }
}

function checkRm(args, ctx, state) {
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
// Subcommands that do not change files in the working tree.
const GIT_READS = new Set([
  'add', 'annotate', 'blame', 'branch', 'cat-file', 'check-ignore', 'commit', 'config', 'count-objects',
  'describe', 'diff', 'diff-tree', 'fetch', 'for-each-ref', 'grep', 'help', 'log', 'ls-files', 'ls-tree',
  'merge-base', 'name-rev', 'push', 'reflog', 'remote', 'rev-list', 'rev-parse', 'shortlog', 'show',
  'show-ref', 'status', 'tag', 'version', 'whatchanged',
]);

// --output and what git may accept as a short form of it. Not --output-indicator-*.
const GIT_OUTPUT = /^--out(p(ut?)?)?(=|$)/;

// `git diff` compares any two files, tracked or not, without --no-index when a
// path points outside the repository or when git runs outside one. So the
// folder and every path must stay inside the project. A word with a variable
// in it cannot be placed and counts as outside.
function diffLeavesProject(rest, state) {
  if (state.cwdMoved || !insideProject(state.cwd)) return true;
  return rest.some((a) => {
    if (a.text.startsWith('-')) return false;
    const expanded = a.exp ? null : expandTilde(a.text, state.cwd);
    return expanded === null || !insideProject(path.resolve(state.cwd, expanded));
  });
}

function checkGit(args, state) {
  let i = 0;
  let relocated = false; // git is told to work in another folder or repository
  for (; i < args.length; i++) {
    const t = args[i].text;
    if (/^-c/.test(t) || t.startsWith('--config-env')) return deny(state, REASON.gitConfig);
    if (/^(-C$|--git-dir|--work-tree)/.test(t)) relocated = true;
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

  // On every subcommand: --no-index reads files outside the repository, tracked
  // or not, and --output writes any file. git diff, log and show are allowed
  // without a prompt and run outside the sandbox.
  if (options.some((a) => abbreviates(a.text, '--no-index', 6)))
    return deny(state, REASON.gitNoIndex);
  if (options.some((a) => GIT_OUTPUT.test(a.text))) return deny(state, REASON.gitOutput);
  if (sub.text === 'diff' && (relocated || diffLeavesProject(rest, state)))
    return deny(state, REASON.gitOutside);

  // `git apply` writes whatever files the patch names. Other subcommands that
  // are not known to leave the working tree alone ask when given a safety path.
  // A read-only subcommand writes a file too when given --output.
  const writesOutput = rest.some((a) => OUTPUT_OPTION.test(a.text));
  if (sub.text === 'apply') ask(state, REASON.safetyBash);
  else if ((!GIT_READS.has(sub.text) || writesOutput) && rest.some((a) => safetyTouch(a, state)))
    ask(state, REASON.safetyBash);

  if (sub.text === 'commit') {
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
    // core.* holds hooksPath, sshCommand, pager and editor; include.* pulls in
    // another config file; an alias can run a shell command. Reading them is
    // denied too: telling a read from a write would need deeper parsing.
    const risky = (a) =>
      a.exp ||
      GLOB.test(a.mask) ||
      /^(core|include|includeif|alias)(\.|$)/i.test(a.text) ||
      ['-e', '--edit', 'edit'].includes(a.text);
    if (rest.some(risky) || !gitConfigAllowed(rest)) return deny(state, REASON.gitConfigKey);
  }
}

const CONFIG_READS = ['--get', '--get-all', '--get-regexp', '--get-urlmatch', '--get-color', '--get-colorbool', '-l', '--list'];
const CONFIG_SCOPES = ['--global', '--local', '--worktree'];
// The only keys a command may set. Each holds a name, an address or a yes/no
// style choice about git's own behaviour; none names a program, a file or a
// URL, which is how other keys (diff.external, filter.*, credential.helper,
// pager.*, sequence.editor, remote.*.url) end up running or reaching something.
const CONFIG_WRITABLE = new Set([
  'user.name', 'user.email', 'init.defaultbranch', 'pull.rebase', 'pull.ff', 'fetch.prune',
  'push.autosetupremote', 'rebase.autostash', 'color.ui',
]);

// True for a read, and for `[set] [scope] KEY VALUE` with a key from the list.
// Everything else counts as a write the hook does not allow: another option
// (--file, --add, --unset, ...), another subcommand, more or fewer words.
function gitConfigAllowed(rest) {
  const texts = rest.map((a) => a.text);
  if (texts.includes('--')) return false;
  if (texts.some((t) => CONFIG_READS.includes(t)) || ['get', 'list'].includes(texts[0])) return true;
  const words = texts[0] === 'set' ? texts.slice(1) : texts;
  if (words.some((t) => t.startsWith('-') && !CONFIG_SCOPES.includes(t))) return false;
  const named = words.filter((t) => !t.startsWith('-'));
  if (named.length === 1 && texts[0] !== 'set') return true; // `git config KEY` prints the value
  return named.length === 2 && CONFIG_WRITABLE.has(named[0].toLowerCase());
}

function checkWrangler(args, state) {
  for (const a of args) {
    if (a.text === '--') break;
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

  // The subcommand must be the first word and the script name the second, both
  // plain text. An option in front may take the next word as its value, and a
  // variable may expand to nothing, so either would shift what npm runs.
  const sub = args[0];
  if (!sub) return;
  if (sub.exp) return deny(state, REASON.npmForm);
  if (sub.text.startsWith('-')) {
    // Options alone are fine: npm -v, npm --version.
    if (args.some((a) => a.exp || !a.text.startsWith('-'))) deny(state, REASON.npmForm);
    return;
  }
  // npm also accepts shortened subcommand names.
  const short = (full) => sub.text.length >= 2 && full.startsWith(sub.text);
  if (short('run-script') || ['rum', 'urn'].includes(sub.text)) {
    const script = args[1];
    if (!script) return;
    if (script.exp || script.text.startsWith('-')) return deny(state, REASON.npmForm);
    if (script.text === 'deploy') deny(state, REASON.deploy);
  } else if (sub.text === 'x' || short('exec')) {
    checkPackageRun(args.slice(1), ctx, state);
  } else if (sub.text === 'set' || (['config', 'c'].includes(sub.text) && !['get', 'list', 'ls'].includes(args[1]?.text))) {
    // Can write .npmrc without naming it.
    ask(state, REASON.safetyBash);
  }
}

const NPX_FLAGS = ['-y', '--yes', '-n', '--no', '--no-install', '-q', '--quiet', '--silent', '--ignore-existing'];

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
    // Any other option might take the next word as its value.
    else if (!NPX_FLAGS.includes(t) && !/^--(package|workspace)=/.test(t)) return deny(state, REASON.npmForm);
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
    if (t === '-C' || t.startsWith('--chdir')) state.cwdMoved = true;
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
  let hasS = false; // -s: commands come from stdin, the words after are arguments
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
      if (t.startsWith('-') && t.includes('s')) hasS = true;
      if (/[oO]$/.test(t)) i++;
    } else break;
  }
  const first = args[i];
  if (hasC) {
    if (first) checkScript(first.text, state, ctx.depth + 1, true);
    return;
  }
  if (first?.procsub) return deny(state, REASON.shellStdin); // bash <(...)
  // A heredoc or here-string on a shell is scanned as a script, whatever file
  // the shell is given: the file may be another name for stdin.
  const { heredocs, herestrings, piped, stdinFile } = ctx.cmd;
  for (const body of heredocs) checkScript(body, state, ctx.depth + 1, true);
  for (const w of herestrings) checkScript(w.text, state, ctx.depth + 1, true);
  // /dev/stdin, /dev/fd/N and /proc/self/fd/N in any spelling, and "-".
  const fromStdin = !first || hasS || first.text === '-' || /^\/(dev|proc)\//.test(path.resolve(state.cwd, first.text));
  if (!fromStdin) {
    // A script file: the hook cannot see inside it. Its arguments may name a
    // safety path.
    if (args.slice(i + 1).some((a) => safetyTouch(a, state))) ask(state, REASON.safetyBash);
    return;
  }
  if (heredocs.length > 0 || herestrings.length > 0) return;
  // A shell's name among another command's arguments, with nothing fed to it,
  // is only a word: `which bash`.
  if (ctx.net && !piped && !stdinFile) return;
  deny(state, REASON.shellStdin);
}

function decideCommand(command, cwd) {
  const state = {
    deny: null,
    ask: null,
    sawNpm: false,
    setsPath: false,
    shims: null,
    home: os.homedir(),
    cwd,
    cwdMoved: false,
  };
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

// True for the project folder and anything under it, after symlinks.
function insideProject(p) {
  const real = realish(p);
  return projectRoots().some((root) => {
    const rel = path.relative(root, real);
    return !rel.startsWith('..') && !path.isAbsolute(rel);
  });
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

const workingFolder = (input) =>
  typeof input.cwd === 'string' && path.isAbsolute(input.cwd) ? input.cwd : process.cwd();

// ---- Bash commands that may write to the safety setup

// .claude/ is not in this list: the sandbox already write-protects it.
const BASH_SAFETY = [
  ['.github', true],
  ['.githooks', true],
  ['CLAUDE.md', false],
  ['wrangler.jsonc', false],
  ['.npmrc', false],
];
// A safety name inside a longer string, such as code or a path with a variable.
const SAFETY_MENTION = /(^|[^\w.-])(\.github|\.githooks|CLAUDE\.md|wrangler\.jsonc|\.npmrc)($|[^\w.-])/;
const WILDCARD = /[*?[]/;
// Stands in for "." so that a wildcard also matches names that start with a dot.
const DOT = '·';
const dotless = (text) => text.replaceAll('.', DOT);

// Commands that only read the files they are given.
const READERS = new Set([
  '[', '[[', 'basename', 'cat', 'cmp', 'cut', 'df', 'diff', 'dirname', 'du', 'echo', 'egrep', 'fgrep',
  'file', 'grep', 'head', 'jq', 'less', 'ls', 'md5sum', 'nl', 'od', 'printf', 'readlink', 'realpath', 'rg',
  'sha256sum', 'stat', 'tail', 'test', 'tree', 'type', 'wc', 'which', 'wrangler',
]);
// The first argument of these is the script they run, not a file they write.
const INTERPRETERS = new Set(['node', 'python', 'python3', 'deno', 'bun', 'tsx', 'ruby', 'perl', 'php']);
// Checked where the command they wrap is checked.
const UNWRAPPED = new Set(['git', 'npm', 'npx', 'command', 'env', 'timeout', 'eval', ...SHELLS, ...Object.keys(WRAPPER_VALUES)]);

// Options that make a read-only command write a file.
const OUTPUT_OPTION = /^--(ou|log-file)/i; // --output, --outfile, --outdir, --log-file
const SHORT_OUTPUT = { tree: /^-[^-]*o/, less: /^-[^-]*[oO]/ };
const CURL_NAMES_FILE = /^(--remote-name|--remote-header-name|--output-dir|-[^-]*[OJ])/;

// True when a sed script may write files itself: it has a "w" in it (the w
// command or the w flag of s///), or it comes from a file the hook cannot see.
function sedScriptWrites(args) {
  const scripts = [];
  let firstWord = null;
  let named = false;
  for (let i = 0; i < args.length; i++) {
    const t = args[i].text;
    if (/^(--file|-[^-]*f)/.test(t)) return true;
    if (t.startsWith('--expression=')) scripts.push(t);
    else if (t === '--expression' || /^-[^-]*e$/.test(t)) scripts.push(args[++i]?.text ?? '');
    else if (/^-[^-]*e/.test(t)) scripts.push(t); // -es/a/b/
    else if (!t.startsWith('-')) firstWord ??= t;
    else continue;
    named ||= t.startsWith('-');
  }
  if (!named && firstWord !== null) scripts.push(firstWord);
  return scripts.some((script) => /w/i.test(script));
}

function isReader(name, args) {
  if (READERS.has(name)) return !args.some((a) => OUTPUT_OPTION.test(a.text) || SHORT_OUTPUT[name]?.test(a.text));
  if (name === 'sed') return !args.some((a) => /^(--i|-[^-]*i)/.test(a.text)); // -i, -ni, --in-place
  if (name === 'find')
    return !args.some((a) => /^-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/.test(a.text));
  return false;
}

function segmentMatches(pattern, name) {
  if (!WILDCARD.test(pattern)) return pattern === name;
  try {
    return path.matchesGlob(dotless(name), dotless(pattern));
  } catch {
    return true;
  }
}

// 'inside': the path is, or is under, a safety path. 'above': it is a folder
// that holds one. Wildcards in the path are matched one segment at a time.
// What bash puts in place of a leading ~, ~+ or ~user. Null when the hook
// cannot know: ~- (the folder before the last cd) and another user's home.
function expandTilde(text, cwd) {
  const m = /^~([^/]*)(\/.*)?$/s.exec(text);
  if (!m) return text;
  const rest = m[2] ?? '';
  if (m[1] === '') return os.homedir() + rest;
  if (m[1] === '+') return cwd + rest;
  try {
    const me = os.userInfo();
    if (m[1] === me.username) return me.homedir + rest;
  } catch {
    // no user entry: fall through
  }
  return null;
}

function safetyRelation(text, cwd) {
  if (text === '') return null;
  const abs = path.resolve(cwd, expandTilde(text, cwd) ?? text);
  const forms = WILDCARD.test(text) ? [abs] : [...new Set([abs, realish(abs)])];
  let above = false;
  for (const form of forms) {
    const all = form.split('/').filter(Boolean);
    const open = all.indexOf('**'); // "**" can stand for any number of folders
    const given = open === -1 ? all : all.slice(0, open);
    for (const root of projectRoots()) {
      for (const [name, isFolder] of BASH_SAFETY) {
        const safe = [...root.split('/').filter(Boolean), name];
        const shared = Math.min(given.length, safe.length);
        let same = true;
        for (let i = 0; i < shared && same; i++) same = segmentMatches(given[i], safe[i]);
        if (!same) continue;
        if (given.length < safe.length) {
          if (open !== -1) return 'inside';
          above = true;
        } else if (given.length === safe.length || isFolder) return 'inside';
      }
    }
  }
  return above ? 'above' : null;
}

// Whether one word of a command may point at the safety setup.
function safetyTouch(word, state) {
  const text = word.text;
  const codeLike = word.exp || /[\s'"();,]/.test(text);
  const unknownHome = expandTilde(text, state.cwd) === null; // ~-/x, ~other/x
  if ((codeLike || state.cwdMoved || unknownHome) && SAFETY_MENTION.test(text)) return 'inside';
  if (codeLike) return null;
  const value = text.includes('=') ? text.slice(text.indexOf('=') + 1) : ''; // of=FILE, --out=FILE
  return safetyRelation(text, state.cwd) ?? safetyRelation(value, state.cwd);
}

// Asks when a command that may write is given a safety path. Whether it really
// writes is not worked out: any command not known to be read-only counts.
function checkSafetyArgs(name, args, state) {
  if (UNWRAPPED.has(name)) return;
  if (name === 'patch') return ask(state, REASON.safetyBash); // writes the files its input names
  if (name === 'cd' || name === 'pushd') {
    if (args.some((a) => safetyTouch(a, state) === 'inside')) ask(state, REASON.safetyBash);
    return;
  }
  // curl -O: the file name comes from the URL or the server, not the command.
  if (name === 'curl' && args.some((a) => CURL_NAMES_FILE.test(a.text))) return ask(state, REASON.safetyBash);
  if (name === 'sed' && sedScriptWrites(args)) {
    // The file a script writes sits inside the script text, so a safety name
    // anywhere in an argument counts.
    const names = (a) => BASH_SAFETY.some(([safe]) => a.text.includes(safe));
    if (args.some((a) => names(a) || safetyTouch(a, state))) ask(state, REASON.safetyBash);
    return;
  }
  if (isReader(name, args)) return;
  const own = INTERPRETERS.has(name) && args[0] && !isOption(args[0].text) ? args.slice(1) : args;
  if (own.some((a) => safetyTouch(a, state))) ask(state, REASON.safetyBash);
}

// ---- Bash words that name a secret file

// ".env" or ".dev.vars" at the start of a word, or after a character that
// cannot belong to a longer file name: /.env, =.env, @.env, '.env'. Not
// process.env and not my.env.
const SECRET_MENTION = /(^|[^a-z0-9_.])\.(env|dev\.vars)/i;
const SECRET_NAMES = ['.env', '.env.local', '.dev.vars', '.dev.vars.local'];
// Where one word may hold several names or patterns: a path, --opt=VALUE, code.
const PIECE_BREAK = /[\s/=:,;@'"()<>|&]+/;

// One path segment as a pattern: * ? and [...] as a shell reads them, anything
// else as itself. Unlike a shell's, these wildcards also match a leading dot,
// and upper and lower case count as the same.
function globRegExp(piece) {
  let source = '';
  for (let i = 0; i < piece.length; i++) {
    const c = piece[i];
    const close = c === '[' ? piece.indexOf(']', i + 2) : -1; // a "]" right after "[" is a member
    if (c === '*') source += '.*';
    else if (c === '?') source += '.';
    else if (close !== -1) {
      const negated = '!^'.includes(piece[i + 1]);
      const members = piece.slice(i + (negated ? 2 : 1), close);
      source += `[${negated ? '^' : ''}${members.replace(/[\\\]^]/g, '\\$&')}]`;
      i = close;
    } else source += c.replace(/[\\^$.|+(){}[\]]/g, '\\$&');
  }
  return new RegExp(`^${source}$`, 'i');
}

// Whether one word of a command names a .env or .dev.vars file, in any spelling
// the hook can read: quotes and backslashes are gone, a wildcard counts when it
// could match such a name. The word may be a path, an option with a value or a
// piece of code. Variables are not followed.
function namesSecret(word) {
  const text = word.text.replaceAll('\\', '');
  if (SECRET_MENTION.test(text)) return true;
  if (!WILDCARD.test(text)) return false;
  const shellExpands = WILDCARD.test(word.mask); // a wildcard outside quotes
  return text.split(PIECE_BREAK).some((piece) => {
    // "*" and "??" name everything, not a secret file; a shell's own "*" skips
    // dot files.
    if (!WILDCARD.test(piece) || /^[*?]+$/.test(piece)) return false;
    // ".*" names every dot file when the shell expands it. In quotes it is far
    // more often a regular expression.
    if (/^[.*?]+$/.test(piece)) return shellExpands;
    try {
      const pattern = globRegExp(piece);
      return SECRET_NAMES.some((name) => pattern.test(name));
    } catch {
      return true;
    }
  });
}

// ---- Grep and Glob patterns that could match a secret file

const SECRET_SAMPLES = ['.env', '.env.local', '.dev.vars'];

function globMayMatchSecret(glob) {
  if (glob.startsWith('!')) return true; // "everything except ..."
  const pattern = glob.replace(/^(\.?\/)+/, '');
  const segments = pattern.split('/');
  const firstWild = segments.findIndex((s) => /[*?[{\\]/.test(s));
  const folder = segments.slice(0, firstWild === -1 ? segments.length - 1 : firstWild);
  // A pattern without a folder may be matched against the file name at any depth.
  const patterns = [pattern, `**/${pattern}`].map(dotless);
  try {
    return SECRET_SAMPLES.some((name) =>
      [0, 1, 2, 3, 4, 5, 6, 7].some((depth) => {
        const sample = dotless([...folder, 'a/'.repeat(depth) + name].join('/'));
        return patterns.some((p) => path.matchesGlob(sample, p));
      }),
    );
  } catch {
    return true;
  }
}

function decideFile(tool, toolInput, input) {
  const search = tool === 'Grep' || tool === 'Glob';
  let target;
  if (search) {
    target = optionalString(toolInput.path);
    const glob = optionalString(tool === 'Grep' ? toolInput.glob : toolInput.pattern);
    if (glob !== undefined) {
      if (SECRET_IN_GLOB.test(glob) || globMayMatchSecret(glob))
        return { decision: 'deny', reason: REASON.secretFile };
      if (TRANSCRIPT_AREA.test(glob) && !TOOL_RESULTS.test(glob))
        return { decision: 'deny', reason: REASON.transcript };
    }
    if (target === undefined) return null;
  } else {
    target = requiredString(tool === 'NotebookEdit' ? toolInput.notebook_path : toolInput.file_path);
  }

  const forms = pathForms(target, workingFolder(input));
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
    return decideCommand(requiredString(toolInput.command), workingFolder(input));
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
