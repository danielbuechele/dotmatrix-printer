// Tiny parameter-panel builder: collapsible sections of sliders, selects and
// toggles bound directly to fields of the settings object.

export type Kind = 'physics' | 'render' | 'doc' | 'model';
type Obj = Record<string, unknown>;

interface SliderOpts {
  min: number;
  max: number;
  step?: number;
  unit?: string;
  log?: boolean;
  digits?: number;
  kind?: Kind;
  hint?: string;
}

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

let uid = 0;

const OPEN_KEY = 'dotmatrix.sections';

export class Panel {
  private refreshers: (() => void)[] = [];
  /** open/closed state per section title; survives rebuilds and reloads */
  private openState: Record<string, boolean> = {};
  /** off while the phone tab layout forces sections open, so desktop states aren't overwritten */
  persist = true;

  constructor(readonly root: HTMLElement, readonly onChange: (kind: Kind, key: string) => void) {
    try {
      const saved = JSON.parse(localStorage.getItem(OPEN_KEY) ?? '{}');
      if (saved && typeof saved === 'object') this.openState = saved;
    } catch { /* storage unavailable */ }
  }

  clear(): void {
    // keep the scroll position across a rebuild (restored once it's rebuilt)
    const top = this.root.scrollTop;
    this.root.replaceChildren();
    this.refreshers = [];
    requestAnimationFrame(() => { this.root.scrollTop = top; });
  }

  refresh(): void {
    for (const r of this.refreshers) r();
  }

  section(title: string, open = false, sub?: string): Section {
    const d = el('details', 'sec');
    d.open = this.openState[title] ?? open;
    d.addEventListener('toggle', () => {
      if (!this.persist) return;
      this.openState[title] = d.open;
      try { localStorage.setItem(OPEN_KEY, JSON.stringify(this.openState)); } catch { /* storage unavailable */ }
    });
    const s = el('summary');
    s.append(el('span', 'sec-t', title));
    if (sub) s.append(el('span', 'sec-s', sub));
    d.append(s);
    const body = el('div', 'sec-b');
    d.append(body);
    this.root.append(d);
    return new Section(this, body);
  }

  /** @internal */
  addRefresher(f: () => void): void {
    this.refreshers.push(f);
  }
}

export class Section {
  constructor(private panel: Panel, readonly body: HTMLElement) {}

  slider(label: string, obj: Obj, key: string, o: SliderOpts): HTMLInputElement {
    const id = `c${++uid}`;
    const row = el('div', 'row');
    const lab = el('label', 'lbl', label);
    lab.htmlFor = id;
    const out = el('output', 'val');
    const input = el('input');
    input.type = 'range';
    input.id = id;
    const toPos = (v: number) => (o.log ? Math.log(v / o.min) / Math.log(o.max / o.min) : (v - o.min) / (o.max - o.min));
    const fromPos = (p: number) => {
      let v = o.log ? o.min * Math.pow(o.max / o.min, p) : o.min + p * (o.max - o.min);
      if (o.step) v = Math.round(v / o.step) * o.step;
      return v;
    };
    input.min = '0';
    input.max = '1000';
    input.step = '1';
    const digits = o.digits ?? (o.step && o.step >= 1 ? 0 : 2);
    const show = () => {
      const v = obj[key] as number;
      out.textContent = `${v.toFixed(digits)}${o.unit ? ' ' + o.unit : ''}`;
    };
    const refresh = () => {
      input.value = String(Math.round(Math.min(1, Math.max(0, toPos(obj[key] as number))) * 1000));
      show();
    };
    input.addEventListener('input', () => {
      obj[key] = fromPos(Number(input.value) / 1000);
      show();
      this.panel.onChange(o.kind ?? 'physics', key);
    });
    // double-click the value to type an exact number
    out.title = 'Double-click to type a value';
    out.addEventListener('dblclick', () => {
      const ed = el('input', 'val-ed');
      ed.type = 'number';
      ed.value = String(obj[key]);
      ed.step = 'any';
      out.replaceWith(ed);
      ed.focus();
      ed.select();
      const done = (commit: boolean) => {
        if (commit && ed.value !== '' && isFinite(Number(ed.value))) {
          obj[key] = Number(ed.value);
          this.panel.onChange(o.kind ?? 'physics', key);
        }
        ed.replaceWith(out);
        refresh();
      };
      ed.addEventListener('keydown', e => {
        if (e.key === 'Enter') done(true);
        if (e.key === 'Escape') done(false);
      });
      ed.addEventListener('blur', () => done(true), { once: true });
    });
    row.append(lab, out, input);
    if (o.hint) row.append(el('div', 'hint', o.hint));
    this.body.append(row);
    this.panel.addRefresher(refresh);
    refresh();
    return input;
  }

  select<T extends string | number>(label: string, obj: Obj, key: string, options: [T, string][], kind: Kind = 'physics'): HTMLSelectElement {
    const id = `c${++uid}`;
    const row = el('div', 'row row-sel');
    const lab = el('label', 'lbl', label);
    lab.htmlFor = id;
    const sel = el('select');
    sel.id = id;
    for (const [v, t] of options) {
      const opt = el('option', undefined, t);
      opt.value = String(v);
      sel.append(opt);
    }
    const refresh = () => { sel.value = String(obj[key]); };
    sel.addEventListener('change', () => {
      const raw = sel.value;
      obj[key] = typeof options[0][0] === 'number' ? Number(raw) : raw;
      this.panel.onChange(kind, key);
    });
    row.append(lab, sel);
    this.body.append(row);
    this.panel.addRefresher(refresh);
    refresh();
    return sel;
  }

  toggle(label: string, obj: Obj, key: string, kind: Kind = 'physics'): HTMLInputElement {
    const id = `c${++uid}`;
    const row = el('div', 'row row-tog');
    const input = el('input');
    input.type = 'checkbox';
    input.id = id;
    const lab = el('label', 'lbl', label);
    lab.htmlFor = id;
    const refresh = () => { input.checked = Boolean(obj[key]); };
    input.addEventListener('change', () => {
      obj[key] = input.checked;
      this.panel.onChange(kind, key);
    });
    // rocker switch: the real checkbox sits invisibly over the drawn switch
    const sw = el('span', 'sw');
    const ui = el('span', 'sw-ui');
    ui.setAttribute('aria-hidden', 'true');
    ui.append(el('span', 'r-o', 'O'), el('span', 'r-i', 'I'));
    sw.append(input, ui);
    row.append(sw, lab);
    this.body.append(row);
    this.panel.addRefresher(refresh);
    refresh();
    return input;
  }

  /** A collapsed sub-group inside a section, for finer or rarely used settings. */
  group(title: string): Section {
    const d = el('details', 'sub');
    const sm = el('summary', undefined, title);
    const body = el('div', 'sub-b');
    d.append(sm, body);
    this.body.append(d);
    return new Section(this.panel, body);
  }

  note(text = '', cls = 'note'): HTMLElement {
    const n = el('p', cls, text);
    this.body.append(n);
    return n;
  }

  append(node: HTMLElement): void {
    this.body.append(node);
  }
}

