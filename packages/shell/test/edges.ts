// Where what the app draws starts on a Mac, worked out from what Aluminium is told, without a window. macOS keeps room
// beside what it draws: 2 points beside a text, and 7 beside a button (6 beside a small one) in a program that was made
// with an SDK from before macOS 26, as the Node of the app is. A container can be told to line up what is seen instead
// (`LayoutSemantics::alignment_rects` in Aluminium's layout.rs, whose rules these are).

type Dim = 'Auto' | { Px: number };
type Sides = Record<'left' | 'right', number>;
interface Style {
  align_items: string | null;
  align_self: string | null;
  control_size: string;
  flex_grow: number;
  gap: number;
  justify_content: string | null;
  margin: Sides;
  max_width: Dim;
  padding: Sides;
  semantics: { alignment_rects: boolean } | null;
  text_align: string;
  width: Dim;
}
interface Node {
  kind: unknown;
  parent: number | null;
  children: number[];
  style?: Style;
  props: Record<string, unknown>;
}
const PLAIN: Style = {
  ...{ align_items: null, align_self: null, control_size: 'Regular', flex_grow: 0, gap: 0, justify_content: null },
  ...{ max_width: 'Auto', semantics: null, text_align: 'Start', width: 'Auto' },
  margin: { left: 0, right: 0 },
  padding: { left: 0, right: 0 },
};

/** A text or a button whose edge is not where that of what is above it is. By how many points it is further in. */
export interface Apart {
  /** Its test id. */
  id: string;
  says: string;
  beside: string;
  by: number;
}

export class Edges {
  private readonly nodes = new Map<number, Node>();
  /** Without it, it is as if no container had been told to line up what is seen. */
  private told = true;

  /** What Aluminium is told, in the order it is. */
  take(ops: Record<string, never>[]): void {
    for (const op of ops) {
      const [name, its] = Object.entries(op)[0] as [string, Record<string, never>];
      const { id, child, parent, before } = its as Record<string, number>;
      if (name === 'CreateNode') this.nodes.set(id, { kind: its.kind, parent: null, children: [], props: {} });
      else if (name === 'SetStyle') this.nodes.get(id)!.style = its.style;
      else if (name === 'SetProp') Object.assign(this.nodes.get(id)!.props, its.prop);
      else if (name === 'InsertChild' || name === 'InsertSlotChild') {
        this.leave(child);
        const into = this.nodes.get(parent)!.children;
        into.splice(before === null || !into.includes(before) ? into.length : into.indexOf(before), 0, child);
        this.nodes.get(child)!.parent = parent;
      } else if (name === 'RemoveNode') {
        this.leave(id);
        this.remove(id);
      }
    }
  }
  private leave(id: number): void {
    const from = this.nodes.get(this.nodes.get(id)?.parent ?? -1);
    from?.children.splice(from.children.indexOf(id), 1);
  }
  private remove(id: number): void {
    this.nodes.get(id)?.children.forEach((child) => this.remove(child));
    this.nodes.delete(id);
  }

  private style = (id: number): Style => ({ ...PLAIN, ...this.nodes.get(id)!.style });
  private shown = (id: number) =>
    this.nodes.get(id)!.children.filter((child) => {
      const { props } = this.nodes.get(child)!;
      return !props.Hidden;
    });

  /** How much further in than its frame it is seen to start and to end. */
  private inset(id: number): [number, number] {
    const { kind } = this.nodes.get(id)!;
    const { width, max_width, align_items, semantics, padding, margin, control_size } = this.style(id);
    if (kind === 'Label') return [2, 2];
    if (kind === 'Button') return control_size === 'Small' ? [6, 6] : [7, 7];
    if ((kind !== 'Row' && kind !== 'Column') || width !== 'Auto' || max_width !== 'Auto') return [0, 0];
    const all = this.shown(id).map((child) => this.inset(child));
    let [left, right] = [0, 0];
    if (kind === 'Row') [left, right] = [all[0]?.[0] ?? 0, all.at(-1)?.[1] ?? 0];
    else if (!(this.told && semantics?.alignment_rects) && all.length) {
      if (align_items !== 'End') left = Math.min(...all.map(([l]) => l));
      if (align_items !== 'Start') right = Math.min(...all.map(([, r]) => r));
    }
    return [padding.left || margin.left ? 0 : left, padding.right || margin.right ? 0 : right];
  }

  /** How wide it is, if that is not up to a text or to the room there is. */
  private wide(id: number): number | null {
    const { width, flex_grow, gap, padding } = this.style(id);
    if (width !== 'Auto') return width.Px;
    const { kind } = this.nodes.get(id)!;
    if (flex_grow || !['Row', 'Column', 'Surface'].includes(String(kind))) return null;
    const all = this.shown(id).map((child) => this.wide(child));
    if (all.includes(null)) return null;
    const its = all as number[];
    const room = kind === 'Row' ? its.reduce((sum, each) => sum + each, gap * (its.length - 1)) : Math.max(0, ...its);
    return room + padding.left + padding.right;
  }

  /**
   * Where each text, button and box is seen to start. `mac`: with the room it keeps. What is after a text, or not at the
   * start, is somewhere we can't tell: what is in that is counted from there, and is never where anything else is.
   */
  private starts(mac: boolean): Map<number, number> {
    const found = new Map<number, number>();
    const elsewhere = (id: number) => id * 1_000_000;
    const place = (id: number, at: number) => {
      const { kind } = this.nodes.get(id)!;
      const { padding, gap, justify_content, align_items, semantics, text_align } = this.style(id);
      if (kind !== 'Label' || text_align === 'Start') {
        found.set(id, at + (mac && (kind === 'Label' || kind === 'Button') ? this.inset(id)[0] : 0));
      }
      const from = at + padding.left;
      const lined = mac && this.told && !!semantics?.alignment_rects;
      if (kind === 'Row') {
        let next = ['Start', 'SpaceBetween', null].includes(justify_content) ? from : null;
        this.shown(id).forEach((child, nth) => {
          const { margin } = this.style(child);
          if (next !== null) next += margin.left - (lined && nth ? this.inset(child)[0] : 0);
          place(child, next ?? elsewhere(child));
          const wide = justify_content === 'SpaceBetween' ? null : this.wide(child);
          next = next !== null && wide !== null ? next + wide + margin.right + gap : null;
        });
        return;
      }
      for (const child of this.shown(id)) {
        const { margin, align_self } = this.style(child);
        const starts = ['Start', 'Stretch', null].includes(align_self ?? align_items);
        place(child, starts ? from + margin.left - (lined ? this.inset(child)[0] : 0) : elsewhere(child));
      }
    };
    for (const [id, { parent }] of this.nodes) if (parent === null) place(id, 0);
    return found;
  }

  /** Whether something with this test id is there. */
  has = (id: string): boolean => [...this.nodes.values()].some(({ props }) => props.AccessibilityIdentifier === id);

  private says(id: number): string {
    const { props, children } = this.nodes.get(id)!;
    const own = props.Text ?? props.Title ?? props.AccessibilityIdentifier ?? props.AccessibilityLabel;
    return typeof own === 'string' ? own : (children.map((child) => this.says(child)).find(Boolean) ?? '');
  }

  /** Each text and button that would start where something above or below it does, but for the room macOS keeps. */
  apart(told = true): Apart[] {
    this.told = told;
    const [plain, seen] = [this.starts(false), this.starts(true)];
    const order: number[] = [];
    const walk = (id: number) => {
      order.push(id);
      this.shown(id).forEach(walk);
    };
    for (const [id, { parent }] of this.nodes) if (parent === null) walk(id);
    const up = (id: number) => {
      const all = [id];
      for (let at = this.nodes.get(id)!.parent; at !== null; at = this.nodes.get(at)!.parent) all.push(at);
      return all;
    };
    const drawn = (id: number) => {
      const { kind, props } = this.nodes.get(id)!;
      return kind === 'Label' || (kind === 'Surface' && Number(props.BorderWidth) > 0);
    };
    return order.flatMap((id, nth) => {
      if (!['Button', 'Label'].includes(String(this.nodes.get(id)!.kind)) || !plain.has(id)) return [];
      const mine = up(id);
      const beside = (other: number) => {
        if (!drawn(other) || mine.includes(other) || plain.get(other) !== plain.get(id)) return false;
        return this.nodes.get(up(other).find((one) => mine.includes(one))!)!.kind !== 'Row';
      };
      // The nearest above it, wherever that is. Without one, what comes right after it.
      const after = order.slice(nth + 1).find(drawn);
      const other = order.slice(0, nth).reverse().find(beside) ?? (after !== undefined && beside(after) ? after : null);
      const by = other === null ? 0 : seen.get(id)! - seen.get(other)!;
      if (!by) return [];
      const { AccessibilityIdentifier: called = '' } = this.nodes.get(id)!.props;
      return [{ id: String(called), says: this.says(id), beside: this.says(other!), by }];
    });
  }
}
