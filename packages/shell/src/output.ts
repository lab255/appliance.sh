/** What a terminal prints, turned into plain text and kept for the views. */

/** How much text a transcript keeps, in characters. */
const KEEP = 512 * 1024;

/**
 * Text that outlives the view showing it: a log view takes only what
 * arrives while it is on screen, so each new view is filled from here.
 */
export class Transcript {
  private kept = '';
  private view: ((text: string) => void) | null = null;
  /** Called when a view must start again, because the text was cleared. */
  onClear: () => void = () => undefined;

  get text(): string {
    return this.kept;
  }

  write(text: string): void {
    if (!text) return;
    this.kept += text;
    if (this.kept.length > KEEP) {
      const cut = this.kept.indexOf('\n', this.kept.length - KEEP / 2);
      this.kept = this.kept.slice(cut + 1);
    }
    this.view?.(text);
  }

  /** Start on a new line, unless already on one. */
  line(text: string): void {
    this.write(`${!this.kept || this.kept.endsWith('\n') ? '' : '\n'}${text}\n`);
  }

  clear(): void {
    this.kept = '';
    this.view = null;
    this.onClear();
  }

  /** Fill a new view and keep it up to date until the returned call. */
  attach(view: (text: string) => void): () => void {
    this.view = view;
    if (this.kept) view(this.kept);
    return () => {
      if (this.view === view) this.view = null;
    };
  }
}

const ESC = '\x1b';

/** Drops terminal escapes and control characters; a carriage return ends a line. */
export class Plain {
  private mode: 'text' | 'start' | 'csi' | 'osc' | 'oscEnd' = 'text';
  private cr = false;

  push(text: string): string {
    let out = '';
    for (const c of text) out += this.char(c);
    return out;
  }

  private char(c: string): string {
    switch (this.mode) {
      case 'start':
        if (c === '[') this.mode = 'csi';
        else if (']P_^'.includes(c)) this.mode = 'osc';
        else if (!'()#'.includes(c)) this.mode = 'text';
        return '';
      case 'csi':
        if (c >= '@' && c <= '~') this.mode = 'text';
        return '';
      case 'osc':
        if (c === '\x07') this.mode = 'text';
        else if (c === ESC) this.mode = 'oscEnd';
        return '';
      case 'oscEnd':
        this.mode = 'text';
        return '';
      case 'text':
        break;
    }
    const afterCr = this.cr;
    this.cr = c === '\r';
    if (c === '\r') return '\n';
    if (c === '\n') return afterCr ? '' : c;
    if (c === ESC) {
      this.mode = 'start';
      return '';
    }
    return c === '\t' || (c >= ' ' && !(c >= '\x7f' && c < '\xa0')) ? c : '';
  }
}

const MARK = '\x1e';

export type Piece = { text: string } | { code: number; folder: string };

/**
 * Splits a shell's output at its prompts, which are made to read
 * `\x1e<token>:<exit code>:<folder>\x1e`: one ends each command.
 */
export class Framer {
  private held = '';
  private readonly head: string;

  constructor(token: string) {
    this.head = `${MARK}${token}:`;
  }

  push(text: string): Piece[] {
    this.held += text;
    const pieces: Piece[] = [];
    const take = (n: number) => {
      if (n > 0) pieces.push({ text: this.held.slice(0, n) });
      this.held = this.held.slice(n);
    };
    for (;;) {
      const start = this.held.indexOf(MARK);
      if (start < 0) {
        take(this.held.length);
        return pieces;
      }
      take(start);
      if (!this.held.startsWith(this.head.slice(0, this.held.length))) {
        take(1); // someone else's control character
        continue;
      }
      const end = this.held.indexOf(MARK, 1);
      if (end < 0) return pieces; // the prompt is still arriving
      const [, code, folder] = /^(\d*):?(.*)$/s.exec(this.held.slice(this.head.length, end)) ?? [];
      this.held = this.held.slice(end + 1);
      pieces.push({ code: Number(code || -1), folder: folder ?? '' });
    }
  }
}
