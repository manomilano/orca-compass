import { emitKeypressEvents, type Key } from 'node:readline';
import { PassThrough, type Readable, type Writable } from 'node:stream';

export interface Terminal {
  input: Readable & { isRaw?: boolean; setRawMode?: (raw: boolean) => unknown };
  output: Writable & { columns?: number; rows?: number };
  plain?: boolean;
}

export class Canceled extends Error {}

/** One input queue for the whole session, including keys typed while a menu changes. */
export function openTerminal({ input, output, plain }: Terminal) {
  const raw = !!input.setRawMode && !plain && (output.columns ?? 80) >= 40 && (output.rows ?? 24) >= 10;
  const previous = input.isRaw ?? false;
  const stream = new PassThrough();
  const queue: Key[] = [];
  let wake = () => {};
  let closed = false;
  const push = (key: Key) => {
    queue.push(key);
    wake();
  };
  const end = () => {
    closed = true;
    wake();
  };
  const cancel = () => {
    queue.length = 0;
    end();
  };
  const next = async () => {
    while (!queue.length && !closed) await new Promise<void>((resolve) => (wake = resolve));
    const key = queue.shift();
    if (!key || (key.ctrl && ['c', 'd', 'z'].includes(key.name ?? ''))) throw new Canceled();
    return key;
  };
  if (raw) {
    emitKeypressEvents(stream);
    stream.on('keypress', (_char: string, key: Key) => push(key));
    input.setRawMode!(true);
  } else {
    let buffer = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      if (/[\x03\x04\x1a]/.test(chunk)) return cancel();
      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop()!;
      for (const line of lines) push({ sequence: line.trim() });
    });
  }
  stream.on('end', end);
  input.on('close', end);
  input.on('error', cancel);
  process.on('SIGINT', cancel);
  input.pipe(stream);
  const close = () => {
    process.off('SIGINT', cancel);
    input.off('close', end);
    input.off('error', cancel);
    input.unpipe(stream);
    stream.destroy();
    if (raw) input.setRawMode!(previous);
  };

  const write = (s: string) => output.write(s);
  const say = (s = '') => write(s + '\n');
  const ask = async (prompt: string) => {
    write(prompt);
    if (!raw) return (await next()).sequence ?? '';
    let answer = '';
    for (;;) {
      const k = await next();
      if (k.name === 'return' || k.name === 'enter' || k.name === 'escape') {
        say();
        return k.name === 'escape' ? '' : answer.trim();
      }
      if (k.name === 'backspace' && answer) {
        answer = answer.slice(0, -1);
        write('\b \b');
      } else if (!k.ctrl && !k.meta && k.sequence && !/[\p{Cc}]/u.test(k.sequence)) {
        answer += k.sequence;
        write(k.sequence);
      }
    }
  };

  /** In a checklist, Enter accepts all toggles. Escape or Back discards just those toggles. */
  const menu = async (items: string[], checked?: boolean[], initial = 0) => {
    let at = initial;
    const back = items.lastIndexOf('Back');
    const label = (i: number) => checked && i < checked.length ? `[${checked[i] ? 'x' : ' '}] ${items[i]}` : items[i];
    const toggle = (i: number) => {
      if (!checked || i >= checked.length) return false;
      checked[i] = !checked[i];
      return true;
    };
    if (!raw) {
      for (;;) {
        items.forEach((_, i) => say(`  ${i + 1}. ${label(i)}`));
        const answer = await ask(checked ? 'Number to toggle, Enter to accept: ' : `Choose a number [${initial + 1}]: `);
        if (answer === '') return initial;
        if (answer.toLowerCase() === 'back' && back >= 0) return back;
        const i = Number(answer) - 1;
        if (!Number.isInteger(i) || i < 0 || i >= items.length) say('Choose a listed number.');
        else if (!toggle(i)) return i;
      }
    }
    say('↑ ↓ Move   ' + (checked ? 'Space Toggle   Enter Accept' : 'Enter Select') + (back >= 0 ? '   Esc Back' : ''));
    const height = Math.min(items.length, (output.rows ?? 24) - 3);
    const width = (output.columns ?? 80) - 1;
    for (;;) {
      const start = Math.max(0, Math.min(at - Math.floor(height / 2), items.length - height));
      const rows = items.slice(start, start + height).map((_, j) => {
        const i = start + j;
        const line = `${at === i ? '>' : ' '} ${label(i)}`.replace(/[\p{Cc}]/gu, ' ');
        return '\x1b[2K' + (line.length > width ? line.slice(0, width - 1) + '…' : line);
      });
      write(rows.join('\n') + '\r');
      const k = await next();
      if ((k.name === 'escape' && back >= 0) || k.name === 'return' || k.name === 'enter') {
        say();
        return k.name === 'escape' ? back : at;
      }
      if (k.name === 'up') at = (at + items.length - 1) % items.length;
      if (k.name === 'down') at = (at + 1) % items.length;
      if (k.name === 'space') toggle(at);
      if (height > 1) write(`\x1b[${height - 1}A`);
    }
  };
  return { say, ask, menu, close };
}
